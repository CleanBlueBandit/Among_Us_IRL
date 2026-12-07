// The Express app, the HTTP server and socket.io. Every other module shares these.
import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';

export const app = express();
export const httpServer = createServer(app);
export const io = new Server(httpServer);
