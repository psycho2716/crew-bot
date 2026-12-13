import '../src/db.js';
import '../src/bots.js';
import { protectMessage } from '../src/privacy.js';
import { findSensitive } from '../src/privacy-detect.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Links (and the file/folder IDs in them) are never hidden; real keys and card numbers still are. */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-privacy-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';
process.env.XAI_API_KEY = 'test';

const FOLDER = '1qGkZ8vXw3Lm9TbR2yNcP5dHf7JsA0eUo';
const link = `https://drive.google.com/drive/folders/${FOLDER}`;

// Test 1: Link only - should remain whole
const text1 = `Open ${link} please`;
const r1 = await protectMessage('usr_p', null, text1);
console.log('Test 1 - Link only:');
console.log('  Input:', text1);
console.log('  Output:', r1.text);
console.log('  Same:', r1.text === text1);

// Test 2: Link + standalone value  
const text2 = `Open ${link} and also ${FOLDER}`;
const r2 = await protectMessage('usr_p', null, text2);
console.log('Test 2 - Link + standalone:');
console.log('  Input:', text2);
console.log('  Output:', r2.text);
console.log('  Expected: Open <link> and also [secret OLD_SECRET]');
console.log('  Match:', r2.text === `Open ${link} and also [secret OLD_SECRET]`);

// Test 3: Just the folder ID without link
const text3 = `The folder is ${FOLDER}`;
const r3 = await protectMessage('usr_p', null, text3);
console.log('Test 3 - Just folder ID:');
console.log('  Input:', text3);
console.log('  Output:', r3.text);