# Doodle Guessr — Multiplayer Drawing Game

A real-time multiplayer drawing and guessing game. Players take turns drawing a chosen word while others race to guess it in the chat. Made with a Distributed Systems approach.

## Tech Stack

- **Backend:** Node.js, Express, Socket.IO
- **Database:** MongoDB 
- **Messaging:** RabbitMQ , Redis 
- **Frontend:** Vanilla HTML, CSS

## Features

- Real-time drawing synced across all players via Socket.IO
- Room creation, joining, and lobby management
- Turn-based rounds with a configurable draw timer, and word choices
- Automatic room leader re-election when the creator disconnects
- RabbitMQ for decoupled background processing, offloads heavy processes(like persisent finals scores to the DB) keeping the core game loop lag free
- Redis used as a Socket.IO adapter, enabling horizontal scaling across multiple server instances — all nodes share the same pub/sub channel so any server can broadcast to any client


## Getting Started

### Prerequisites
- Node.js >= 18
- MongoDB
- Redis
- RabbitMQ

### Setup

```bash
cd backend
npm install
```

Create a `.env` file in `backend/`:

```env
PORT=5000
NODE_ENV=development
MONGODB_URI=mongodb://localhost:27017/scribble_game
REDIS_URL=redis://localhost:6379
RABBITMQ_URL=amqp://localhost
JWT_SECRET=your_secret_here
CORS_ORIGIN=http://localhost:3000
```

### Run

```bash
# Start backend
npm run dev

# Serve frontend (from frontend/)
npx serve .
```

## Project Structure

```
backend/
├── server.js
└── src/
    ├── api/         
    ├── config/       
    ├── models/       
    ├── queue/        
    ├── services/     
    ├── socket/       
    └── utils/        

frontend/
├── index.html        
├── lobby.html       
├── room.html         
├── game.html        
└── style.css
```

## API

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/v1/users/register` | Register or identify a user |
| GET | `/api/v1/users/:userId` | Get user details |
| POST | `/api/v1/rooms` | Create a room |
| GET | `/api/v1/rooms` | List available rooms |
| GET | `/api/v1/rooms/:roomId` | Get room details |
| POST | `/api/v1/rooms/:roomId/join` | Join a room |
| POST | `/api/v1/rooms/:roomId/leave` | Leave a room |
| PUT | `/api/v1/rooms/:roomId/settings` | Update room settings |
| POST | `/api/v1/rooms/:roomId/start` | Start the game |

## Socket Events

| Event | Direction | Description |
|-------|-----------|-------------|
| `joinRoom` | Client → Server | Join a room channel |
| `wordSelectedByDrawer` | Client → Server | Drawer picks a word |
| `drawingAction` | Client → Server | Broadcast a draw stroke |
| `submitGuess` | Client → Server | Submit a word guess |
| `sendChatMessage` | Client → Server | Send a lobby/game chat message |
| `yourTurnToDraw` | Server → Client | Word choices sent to drawer |
| `playerGuessed` | Server → Client | A player's guess result |
| `gameOver` | Server → Client | Game ended with final scores |
