import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { SummonBar } from './summon/SummonBar';
import { isSummonPage } from './summon/bridge';
import './styles/tokens.css';
import './styles/base.css';
import './styles/shell.css';
import './styles/chat.css';
import './styles/cards.css';
import './styles/details.css';
import './styles/modals.css';
import './styles/viewer.css';
import './styles/voice.css';
import './styles/responsive.css';
import './styles/summon.css';

// The desktop app's floating bar loads this same app at #summon (apps/desktop/src/summon.ts).
const summoned = isSummonPage();
if (summoned) document.documentElement.classList.add('is-summon');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {summoned ? <SummonBar /> : <App />}
  </StrictMode>,
);
