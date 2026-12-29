import type { MessageDisposition } from '../db.js';

/** Pipeline verdicts a message can carry into expansion routing. */
export type ParseStatus = Exclude<MessageDisposition, 'recap'>;