# Chesslify

Chesslify is a browser-based chess site with player accounts, ranked online games, a leaderboard, saved game history, and computer play.

## Local development

Requirements: Node.js 20 or newer and a PostgreSQL database.

1. Download and extract the repository.
2. Open a terminal in the project folder.
3. Install packages: \`npm install\`
4. Set the environment variables:
   - \`DATABASE_URL\`: PostgreSQL connection string.
   - \`JWT_SECRET\`: a long, private random value used to sign login sessions.
5. Start the site: \`npm start\`
6. Open http://localhost:3000

Without PostgreSQL, the page can load, but accounts, ranked matchmaking, leaderboard, and permanent history are disabled.

## Render deployment

1. Create a PostgreSQL database and a Node web service.
2. Connect this GitHub repository to the web service.
3. Set the build command to \`npm install\`.
4. Set the start command to \`npm start\`.
5. Add \`DATABASE_URL\` to the web service using the database's internal connection string.
6. Add \`JWT_SECRET\` as a private environment variable. Use a long random value and do not commit it to GitHub.
7. Deploy the service.

## Included features

- Username and password registration and sign-in. Passwords are hashed with bcrypt.
- Account ratings starting at 1200.
- Elo rating updates after ranked games finish.
- Shared matchmaking queue stored in PostgreSQL.
- Online game state stored in PostgreSQL and synchronized by polling, so players connected to different web-service instances can play each other.
- Persistent completed-game history and a top-20 leaderboard.
- Browser chessboard and local computer opponent.

## Notes

PostgreSQL is required for all account and online features. Keep the database attached to the deployment and do not delete it, or saved accounts, ratings, queue entries, and game history will be lost. The computer opponent currently uses a simple move-selection strategy; it is not a chess engine such as Stockfish.
