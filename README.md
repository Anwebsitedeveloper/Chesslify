# Chesslify

Chesslify is a browser-based chess website with local chess and live 1v1 matchmaking.

## Run locally
1. Install Node.js 20 or newer.
2. Download and extract this repository.
3. Open Command Prompt in the project folder.
4. Run:
   ```bash
   npm install
   npm start
   ```
5. Visit http://localhost:3000

## Deploy on Render
Create a **Web Service** from this GitHub repository.
- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`

For permanent completed-game history, create a PostgreSQL database and add its connection string as the `DATABASE_URL` environment variable on the web service. Without this variable, matchmaking works but history is not persisted. The live matchmaking queue is held in server memory, so use one web-service instance.

## Current scope
No user accounts, ratings, or cross-instance matchmaking are included yet.
