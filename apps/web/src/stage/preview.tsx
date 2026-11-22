// Dev-only preview for filming the stage scenes. Not a Vite HTML input, so it
// never reaches the production bundle. Query: scene (a name, or a comma list,
// or "all"), theme (zen, editorial, space, dreamgirl), mode (light, dark), width (px).
import { type ComponentType, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../styles.css';
import * as Stages from './index';

const q = new URLSearchParams(window.location.search);
const theme = q.get('theme') ?? 'zen';
const mode = q.get('mode') ?? 'light';
document.documentElement.dataset.theme = theme;
document.documentElement.dataset.mode = mode;

const names = q.get('scene') ?? 'HomeStage';
const list =
  names === 'all'
    ? ['HomeStage', 'ApprovalsStage', 'ChatStage', 'MailStage', 'AgentsStage']
    : names.split(',');
const width = Number(q.get('width') ?? 600);

const root = document.getElementById('root');
if (!root) throw new Error('preview: no #root');
createRoot(root).render(
  <StrictMode>
    <main style={{ width, padding: 16, boxSizing: 'border-box' }}>
      {list.map((name) => {
        const Scene = (Stages as Record<string, ComponentType | undefined>)[name];
        return Scene ? <Scene key={name} /> : <p key={name}>Unknown scene {name}</p>;
      })}
    </main>
  </StrictMode>,
);
