import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

/** This process's identity on claimed rows: host:pid:random. */
export const INSTANCE_ID = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
