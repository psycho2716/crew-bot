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

const text = 'The 2nd Semester Drive folder where all WFH and accomplishment reports are stored: https://drive.google.com/drive/folders/🔒 SECRET';

console.log('Input text:', text);
const r = await protectMessage('usr_p', null, text);
console.log('Output text:', r.text);
console.log('Hidden:', r.hidden.length);
console.log('Hidden items:', r.hidden.map(h => `${h.kind}: ${h.label} = ${h.value}`));