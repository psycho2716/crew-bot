import '../src/db.js';
import '../src/bots.js';
import { protectMessage } from '../src/privacy.js';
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

console.log('=== Testing link formats and protectMessage ===\n');

// Test various link formats
const testCases = [
  // Standard links
  'Check out https://drive.google.com/drive/folders/1abc123',
  'Visit http://example.com',
  'See www.example.com',
  
  // Links with file IDs
  `Upload it to https://drive.google.com/drive/folders/${FOLDER} please`,
  `The sheet: https://docs.google.com/spreadsheets/d/${FOLDER}/edit#gid=0`,
  `see www.example.com/files/${FOLDER}?card=4111111111111111`,
  
  // Bare IDs (not in links)
  `folder id ${FOLDER}`,
  `Drive file: ${FOLDER}`,
  
  // Other formats
  'Check https://docs.google.com/document/d/1abc123/edit',
  'Go to example.com/path',
];

for (const text of testCases) {
  const r = await protectMessage('usr_p', null, text);
  const status = r.text === text ? '✅ SAME' : '❌ MODIFIED';
  console.log(`${status} "${text}"`);
  if (r.text !== text) {
    console.log(`  -> "${r.text}"`);
    console.log(`  -> hidden: ${r.hidden.length} items`);
  }
}