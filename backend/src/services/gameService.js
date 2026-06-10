import mongoose from 'mongoose';
import Room from '../models/room.js';
import Round from '../models/round.js';
import User from '../models/user.js';
import logger from '../utils/logger.js';
import { getIo } from '../socket/socketManager.js';
import * as wordService from './wordService.js'
import config from '../config/index.js';
import createError from 'http-errors';
import { publishAnalyticsEvent } from '../queue/rabbitmq.js';

const roomScores = new Map(); // roomId -> Map<userId, { score: number, username: string }>

export const POINTS_FOR_GUESSER_BASE = 100;
export const POINTS_FOR_DRAWER_CORRECT_GUESS = 50;
export const MAX_TIME_BONUS = 50; // Max additional points for speed

// Helper function to get user by userId (string field)
const getUserByUserId = async (userId) => {
  try {
    return await User.findOne({ userId }).select('username userId');
  } catch (err) {
    logger.error(`Error fetching user with userId ${userId}: ${err.message}`);
    return null;
  }
};

const setupScoresForGame = async (roomId, players) => {
  const scores = new Map();
  players.forEach(player => {
    scores.set(player.userId, { score: 0, username: player.username });
  });
  roomScores.set(roomId, scores);
  logger.info(`Scores initialized for room ${roomId} with ${players.length} players.`);
};

const awardPoints = async (userId, roomId, points, role) => {
  if (!roomScores.has(roomId)) {
    logger.warn(`Scores not initialized for room ${roomId}. Cannot award points to ${userId}.`);
    return;
  }

  const roomScoreMap = roomScores.get(roomId);

  if (!roomScoreMap.has(userId)) {
    const user = await getUserByUserId(userId);
    const username = user ? user.username : 'Unknown Player';

    roomScoreMap.set(userId, { score: 0, username });
    logger.warn(`User ${userId} not found in scores for room ${roomId}. Added with 0 points.`);
  }

  const playerData = roomScoreMap.get(userId);
  playerData.score += points;

  logger.info(
    `Awarded ${points} points to ${playerData.username} (${userId}, role: ${role}) in room ${roomId}. New score: ${playerData.score}`
  );

  return playerData.score;
};

const calculatePointsForGuess = (room, user, roundStartTime, roundDrawTime) => {
  if (!roundStartTime) return POINTS_FOR_GUESSER_BASE;

  const timeTakenMs = Date.now() - new Date(roundStartTime).getTime();
  const timeTakenSec = Math.max(0, timeTakenMs / 1000);
  const drawTimeSec = roundDrawTime;

  const timeRatio = Math.max(0, (drawTimeSec - timeTakenSec) / drawTimeSec);
  const timeBonus = Math.round(timeRatio * MAX_TIME_BONUS);

  return POINTS_FOR_GUESSER_BASE + timeBonus;
};

const getScoresForRoom = async (roomId) => {
  if (!roomScores.has(roomId)) {
    logger.warn(`Scores requested for room ${roomId} but not found in memory. Attempting to rebuild if room active.`);

    const room = await Room.findOne({ roomId }).populate({
      path: 'players',
      model: User,
      select: 'userId username',
      localField: 'players',
      foreignField: 'userId',
      justOne: false,
    });

    if (room && room.players && room.players.length > 0) {
      await setupScoresForGame(
        roomId,
        room.players.map(p => ({
          userId: p.userId,
          username: p.username,
        }))
      );
    } else {
      return []; // No scores and cannot populate
    }
  }

  const scoresMap = roomScores.get(roomId) || new Map();
  return Array.from(scoresMap.values()).sort((a, b) => b.score - a.score);
};

export const resetScoresForRoom = async (roomId) => {
  if (roomScores.has(roomId)) {
    roomScores.delete(roomId);
    logger.info(`Scores reset for room ${roomId}.`);
  }
  // Extend here to clear persistent scores (e.g. DB/Redis) if applicable
};


const gameTimers = new Map(); // For setTimeout objects
const periodicTimerIntervals = new Map();
const gameEndTimes = new Map(); // roomId -> endTimeInMs

export const emitGameTimerUpdate = (roomId) => {
  const io = getIo();
  if (!io) {
    logger.warn(`[Room ${roomId}] IO object not available in emitGameTimerUpdate. Skipping update.`);
    return;
  }

  const endTime = gameEndTimes.get(roomId);
  let timeLeftInSeconds = 0;

  // DETAILED LOGGING START
  if (endTime) {
    const currentTime = Date.now();
    const timeLeftMs = Math.max(0, endTime - currentTime);
    timeLeftInSeconds = Math.floor(timeLeftMs / 1000);
    
  } else {
    logger.warn(`[TIMER_DEBUG Room ${roomId}] No endTime found for room when emitGameTimerUpdate called.`);
  }
  // DETAILED LOGGING END
  io.to(roomId).emit('gameTimerUpdate', {
    roomId,
    timeLeftInRound: timeLeftInSeconds
  });
};

export const initializeGame = async (roomId) => {
  const room = await Room.findOne({ roomId }).populate({
    path: 'players',
    model: User,
    select: 'userId username socketId',
    localField: 'players',
    foreignField: 'userId'
  });

  if (!room || room.status === 'playing') {
    throw createError(400, `Game initialization failed for room ${roomId}: Room not found or game already in progress.`);
  }

  if (room.players.length < config.gameplay.minPlayersToStart) {
    throw createError(400, `Not enough players to start (min ${config.gameplay.minPlayersToStart}).`);
  }
  

  room.currentRoundNumber = 0;
  room.currentDrawerId = null;
  room.currentWord = null;
  room.wordPool = [];
  room.status = 'playing';
  room.playerDrawOrder = room.players.map(p => p.userId).sort(() => Math.random() - 0.5);
  room.nextDrawerIndex = 0;
  await room.save();

  await setupScoresForGame(roomId, room.players.map(p => ({ userId: p.userId, username: p.username })));

  publishAnalyticsEvent('game_started', {
    roomId,
    settings: room.settings,
    playerCount: room.players.length,
    playerIds: room.players.map(p => p.userId),
  });

  logger.info(`Game initialized for room ${roomId}. Draw order: ${room.playerDrawOrder.join(', ')}`);
  const io = getIo();
  io.to(roomId).emit('gameStarted', {
    roomId,
    settings: room.settings,
    players: room.players.map(p => ({ userId: p.userId, username: p.username, avatar: p.avatar })),
    playerDrawOrder: room.playerDrawOrder
  });

  await startNextRound(roomId);
};

const selectNextDrawer = (room) => {
  if (!room.playerDrawOrder || room.playerDrawOrder.length === 0) return null;
  if (room.nextDrawerIndex >= room.playerDrawOrder.length || room.nextDrawerIndex < 0) {
    room.nextDrawerIndex = 0;
  }
  const drawerId = room.playerDrawOrder[room.nextDrawerIndex];
  room.nextDrawerIndex = (room.nextDrawerIndex + 1) % room.playerDrawOrder.length;
  return drawerId;
};

export const startNextRound = async (roomId) => {
  const room = await Room.findOne({ roomId }).populate({
    path: 'players',
    model: User,
    select: 'userId username socketId',
    localField: 'players',
    foreignField: 'userId'
  });

  if (!room || room.status !== 'playing') {
    logger.warn(`Cannot start next round for ${roomId}: Game not active.`);
    return;
  }

  if (room.currentRoundNumber >= room.settings.rounds) {
    await endGame(roomId, 'all_rounds_completed');
    return;
  }

  room.currentRoundNumber += 1;
  const drawerId = selectNextDrawer(room);
  if (!drawerId) {
    logger.error(`Could not select a drawer for room ${roomId}. Ending game.`);
    await endGame(roomId, 'drawer_selection_failed');
    return;
  }

  const drawerUser = room.players.find(p => String(p.userId) === String(drawerId));
  if (!drawerUser) {
    logger.error(`Drawer user object not found for ID ${drawerId} in room ${roomId}. Ending game.`);
    await endGame(roomId, 'drawer_user_not_found');
    return;
  }

  room.currentDrawerId = drawerId;
  room.currentWord = null;
  const wordChoices = await wordService.getWordChoices(room.settings.wordOptions);

  const currentRoundId = `${roomId}_r${room.currentRoundNumber}`;

  logger.info(`Round ${room.currentRoundNumber} starting in room ${roomId}. Drawer: ${drawerUser.username} (ID: ${drawerId}).`);
  const io = getIo();

  const newRoundData = {
    roomId: room.roomId,
    currentRoundNumber: room.currentRoundNumber,
    totalRounds: room.settings.rounds,
    drawer: {
      userId: drawerUser.userId,
      username: drawerUser.username
    },
    drawTime: room.settings.drawTime,
    currentRoundId
  };

  if (room.currentRoundNumber > 1) {
    io.to(roomId).emit('newRoundStarting', newRoundData);
    logger.info(`Emitted 'newRoundStarting' (round ${newRoundData.currentRoundNumber}, ID ${newRoundData.currentRoundId}) to room ${roomId}. Drawer: ${drawerUser.username}`);
  }

  publishAnalyticsEvent('round_started', {
    roomId,
    roundNumber: room.currentRoundNumber,
    drawerId,
    drawerUsername: drawerUser.username,
    totalRounds: room.settings.rounds,
  });
  

  if (drawerUser.socketId) {
    // Verify exact payload being sent
    const wordChoicePayload = { wordChoices };

    try {
      setTimeout(() => {
        io.to(drawerUser.socketId).emit('yourTurnToDraw', wordChoicePayload, (ackResponse) => {
          if (ackResponse !== 'received') {
            logger.warn(`Drawer ${drawerUser.username} did not acknowledge word choices.`);
          } else {
            logger.info(`Drawer ${drawerUser.username} acknowledged word choices.`);
          }
        });
      }, 2000);
      logger.info(`Emitted yourTurnToDraw to ${drawerUser.username} (socketId: ${drawerUser.socketId})`);
    } catch (error) {
      console.error('FAILED TO EMIT yourTurnToDraw:', error);
      logger.error(`Failed to emit yourTurnToDraw: ${error}`, { 
        socketId: drawerUser.socketId, 
        userId: drawerUser.userId 
      });
    }
  } else {
    console.warn(`NO SOCKET ID for drawer ${drawerUser.username} (ID: ${drawerId})`);
    logger.warn(`No socketId for drawer ${drawerUser.username} (ID: ${drawerId})`);
  }
};

export const handleWordSelection = async (roomId, userId, selectedWord) => {
  const room = await Room.findOne({ roomId });
  if (!room || String(room.currentDrawerId) !== String(userId) || room.status !== 'playing') {
    throw createError(403, 'Not allowed to select word or game not active.');
  }
  if (!selectedWord || typeof selectedWord !== 'string' || selectedWord.trim() === '') {
    throw createError(400, 'Invalid word selected.');
  }

  room.currentWord = selectedWord.trim();
  await room.save();
  const currentRoundId = `${roomId}_r${room.currentRoundNumber}`;
  const roundStartTime = new Date();

  logger.info(`Drawer ${userId} in room ${roomId} selected word: ${room.currentWord}. Drawing phase begins.`);
  const io = getIo();
  const hint = wordService.generateHint(room.currentWord);

  io.to(roomId).emit('drawingPhaseStarted', {
    roomId,
    wordToGuess: selectedWord, 
    drawerId: userId,
    wordHint: hint,
    drawTime: room.settings.drawTime,
    currentRoundId: currentRoundEntry.roundId,
  });

  // Clear any existing timers for this room
  if (gameTimers.has(roomId)) clearTimeout(gameTimers.get(roomId));
  if (periodicTimerIntervals.has(roomId)) clearInterval(periodicTimerIntervals.get(roomId));

  // Calculate absolute end time and store it
  const drawTimeMs = room.settings.drawTime * 1000;
  const endTime = Date.now() + drawTimeMs;
  gameEndTimes.set(roomId, endTime);
  
  // Set the timer for round end
  gameTimers.set(roomId, setTimeout(() => {
    logger.info(`Round timer expired for room ${roomId}.`);
    endRound(roomId, currentRoundEntry, 'timer_expired');
  }, drawTimeMs));

  // Start periodic updates
  const updateIntervalId = setInterval(() => {
    emitGameTimerUpdate(roomId);
  }, 1000); 
  periodicTimerIntervals.set(roomId, updateIntervalId);
  logger.info(`[Room ${roomId}] Started periodic game timer update interval.`);

  // Emit initial timer update
  emitGameTimerUpdate(roomId);
};

export const saveDrawingAction = async (roomId, roundId, userId, drawingActionPayload) => {
  // Validation of drawingActionPayload should occur before this call or here.
  // drawingActionPayload = { action: {type, ...}, vectorTimestamp, clientTimestamp }
  const room = await Room.findOne({ roomId }); // Quick check for drawer and game status
  if (!room || String(room.currentDrawerId) !== String(userId) || room.status !== 'playing') {
    logger.warn(`Drawing action rejected for room ${roomId}, user ${userId}. Not drawer or game not active.`);
    return;
  }

  const updatedRound = await Round.findOneAndUpdate(
    { roundId, roomId, status: 'drawing' },
    { $push: { drawingEvents: { userId, ...drawingActionPayload } } },
    { new: false } // Don't need to return the large document
  );

  if (!updatedRound) {
    logger.warn(`Could not save drawing action: Round ${roundId} not found or not in drawing state.`);
  }
  
};

export const processGuess = async (roomId, roundId, userId, guessPayload) => {

  const room = await Room.findOne({ roomId }).populate({
    path: 'players',
    model: User,
    select: 'userId username socketId',
    localField: 'players',
    foreignField: 'userId'
  }); 
  const user = room.players.find(p => String(p.userId) === String(userId));

  if (!room || !user || room.status !== 'playing' || !room.currentWord) {
    return { error: "Guess rejected: Game not active or word not set." };
  }
  if (String(userId) === String(room.currentDrawerId)) {
    return { error: "Drawer cannot guess." };
  }

  const currentRound = await Round.findOne({ roundId, roomId, status: 'drawing'});
  if (currentRound.guessEvents.some(g => String(g.userId) === String(userId) && g.isCorrect)) {
    return { error: "You have already guessed correctly.", alreadyGuessed: true };
  }

  const isCorrect = guessPayload.guess.trim().toLowerCase() === room.currentWord.toLowerCase();
  let pointsAwarded = 0;
  const guessEventData = {
    userId,
    username: user.username,
    guess: guessPayload.guess,
    vectorTimestamp: guessPayload.vectorTimestamp,
    clientTimestamp: guessPayload.clientTimestamp, // Optional
    isCorrect,
    serverTimestamp: new Date()
  };

  if (isCorrect) {
    pointsAwarded = calculatePointsForGuess(room, user, currentRound.startTime, room.settings.drawTime);
    guessEventData.pointsAwarded = pointsAwarded;
    await awardPoints(userId, roomId, pointsAwarded, 'guesser');
    await awardPoints(room.currentDrawerId, roomId, POINTS_FOR_DRAWER_CORRECT_GUESS, 'drawer');
    logger.info(`User ${user.username} guessed correctly in room ${roomId}. Word: ${room.currentWord}`);
    
  }

  currentRound.guessEvents.push(guessEventData);
  await currentRound.save();

  const io = getIo();
  io.to(roomId).emit('playerGuessed', {
    roomId, roundId,
    userId, username: user.username,
    guess: guessPayload.guess,
    isCorrect,
    pointsAwarded: isCorrect ? pointsAwarded : 0,
    vectorTimestamp: guessPayload.vectorTimestamp,
    serverTimestamp: guessEventData.serverTimestamp.toISOString(), 
  });

  if (isCorrect) {
    const nonDrawerPlayers = room.players.filter(p => String(p.userId) !== String(room.currentDrawerId));
    const correctGuessersThisRound = new Set(currentRound.guessEvents.filter(g => g.isCorrect).map(g => String(g.userId)));
    if (nonDrawerPlayers.every(p => correctGuessersThisRound.has(String(p.userId)))) {
      logger.info(`All players guessed correctly in room ${roomId}, round ${currentRound.currentRoundNumber}. Ending round.`);
      await endRound(roomId, roundId, 'all_guessed');
    }
  }
  return { isCorrect, pointsAwarded: isCorrect ? pointsAwarded : 0, guess: guessPayload.guess };
};

export const processChatMessage = async (roomId, roundId, userId, chatPayload) => {
  const room = await Room.findOne({ roomId });
  const user = await User.findOne({userId}).select('username');

  if(!room || !user) return { error: "Cannot send chat: room or user not found."};
  if(room.status !== 'playing' && room.status !== 'waiting') return {error: "Chat not allowed in current room state."};

  const currentRound = roundId ? await Round.findOne({roundId, roomId}) : null;
  const chatData = {
    userId,
    username: user.username,
    message: chatPayload.message,
    vectorTimestamp: chatPayload.vectorTimestamp,
    clientTimestamp: chatPayload.clientTimestamp,
    messageType: chatPayload.messageType || 'player_chat',
  };

  if(currentRound && room.status === 'playing') {
    currentRound.chatMessages.push(chatData);
    await currentRound.save();
  } else if (room.status === 'waiting') {
    logger.info(`[Room ${roomId}] Lobby chat from ${user.username}: ${chatPayload.message}`);
  }

  const io = getIo();
  io.to(roomId).emit('newChatMessage', {
    roomId, roundId,
    ...chatData
  });
  return chatData;
};

const clearRoomTimers = (roomId) => {
  if (gameTimers.has(roomId)) { clearTimeout(gameTimers.get(roomId)); gameTimers.delete(roomId); }
  if (periodicTimerIntervals.has(roomId)) { clearInterval(periodicTimerIntervals.get(roomId)); periodicTimerIntervals.delete(roomId); }
  gameEndTimes.delete(roomId);
};

export const endRound = async (roomId, roundId, reason) => {
  clearRoomTimers(roomId);

  const room = await Room.findOne({ roomId });
  const round = await Round.findOneAndUpdate(
    { roundId, roomId, status: 'drawing' }, 
    { $set: { endTime: new Date(), status: `ended_${reason}` } },
    { new: true }
  );

  if (!room || !round) {
    logger.warn(`Cannot end round for ${roomId}/${roundId}: Room or round not found, or round not in drawing state.`);
    return;
  }

  logger.info(`Round ${round.currentRoundNumber} ended in room ${roomId}. Reason: ${reason}. Word was: ${round.wordToGuess}`);
  const scores = await getScoresForRoom(roomId);

  const io = getIo();
  io.to(roomId).emit('roundOver', {
    roomId, roundId,
    roundNumber: round.currentRoundNumber,
    word: round.wordToGuess,
    reason,
    scores,
    drawingEvents: round.drawingEvents, 
  });

  setTimeout(async () => {
    const freshRoomState = await Room.findOne({roomId}); 
    if (freshRoomState.status === 'playing') { 
      if (freshRoomState.currentRoundNumber >= freshRoomState.settings.rounds) {
        await endGame(roomId, 'all_rounds_completed');
      } else {
        await startNextRound(roomId);
      }
    }
  }, 4000); 
};

export const endGame = async (roomId, reason) => {
  clearRoomTimers(roomId);
  
  const room = await Room.findOneAndUpdate(
    { roomId, status: 'playing' }, 
    { $set: { status: 'finished', currentDrawerId: null, currentWord: null } },
    { new: true }
  );

  if (!room) {
    logger.warn(`Cannot end game for ${roomId}: Game not found or not active.`);
    return;
  }

  logger.info(`Game ended in room ${roomId}. Reason: ${reason}`);
  const finalScores = await getScoresForRoom(roomId); // Get final scores

  const io = getIo();
  io.to(roomId).emit('gameOver', { roomId, finalScores, reason });
};

export const handlePlayerDisconnectInGame = async (roomId, userId) => {
  const room = await Room.findOne({ roomId });
  if (!room || room.status !== 'playing') {
    return;
  }

  logger.info(`Player ${userId} disconnected from active game in room ${roomId}.`);
  const wasDrawer = String(room.currentDrawerId) === String(userId);

  room.playerDrawOrder = room.playerDrawOrder.filter(pid => String(pid) !== String(userId));

  if (room.players.length -1 < config.gameplay.minPlayersToStart) { // Check remaining players after this one leaves
    logger.info(`Not enough players in room ${roomId} after disconnect. Ending game.`);
    await room.save(); 
    await endGame(roomId, 'not_enough_players');
  } else if (wasDrawer) {
    logger.info(`Drawer ${userId} disconnected from room ${roomId}. Ending current round.`);
    const currentRound = await Round.findOne({roomId, currentRoundNumber: room.currentRoundNumber, status: 'drawing'});
    if (currentRound) {
      await room.save(); 
      await endRound(roomId, currentRound, 'drawer_left');
    } else {

      logger.warn(`Drawer ${userId} left, but no active drawing round found. Proceeding with game state.`);
      await room.save();
    }
  } else {

    await room.save();
    logger.info(`Player ${userId} (not drawer) left room ${roomId}. Game continues.`);
    const io = getIo();

    io.to(roomId).emit('playerLeftMidGame', { roomId, userId, newPlayerDrawOrder: room.playerDrawOrder });
  }
};