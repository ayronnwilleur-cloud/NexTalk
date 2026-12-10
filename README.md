# NexTalk

**Your community. Your conversations.**

NexTalk is a self-hosted web communication app with a compact, nostalgic desktop-client look inspired by early Windows Aero software and 2013–2014 community sites. It includes accounts, profiles, friends, private messages, communities, text channels, voice channels, and real-time presence.

## Requirements

- Node.js 22.5 or newer
- npm
- A modern browser; microphone access requires `localhost` or HTTPS

## Run locally

```sh
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000), create an account, and invite another account to try multi-user chat. For development with automatic server restarts, use `npm run dev`.

The SQLite database and session store are created automatically under `data/`. Back up that directory to preserve account, message, session, and local signing-key data. During local development, NexTalk creates a random session signing key there and reuses it across restarts. Set a long, random `SESSION_SECRET` in the environment before deploying; production mode refuses to start without one. Set `NODE_ENV=production` when deploying behind HTTPS so session cookies are marked secure. Set `PORT` to change the listening port.

## Using NexTalk

- Register and sign in with a username and password. Passwords are hashed with bcrypt; login attempts are rate-limited.
- Add friends by username. Accept or decline incoming requests, open a direct conversation, remove friends, or block them.
- Create a community and share its invitation code. Owners can edit the community, create text/voice channels, assign admins, and remove members.
- Set channel read and write/join access to members, admins, or the owner. The server checks channel access on history, message, voice, and Socket.IO room operations.
- Send persisted text messages and image attachments in friend DMs and text channels. Delete your own messages.
- Join a voice channel to connect with other members over browser WebRTC. The app uses a public STUN server for peer discovery; restrictive networks may require a TURN service to be configured in `public/app.js`.
- Update your profile picture, username, status, and status message in account settings.

## Stack and notes

- Express and Socket.IO provide the HTTP API, sessions, real-time chat, presence, typing indicators, and WebRTC signaling.
- SQLite stores accounts, friend relationships, blocks, communities, memberships, channels, and message history. Sessions are persisted in SQLite too.
- WebRTC audio is peer-to-peer. The signaling service exchanges connection descriptions and candidates; it does not relay voice media.
- The desktop download panel is intentionally a visual “coming soon” notice.

For a public deployment, use HTTPS, set a unique `SESSION_SECRET`, keep `data/` on persistent storage, and configure a TURN relay for reliable voice connectivity across strict NATs and firewalls.
