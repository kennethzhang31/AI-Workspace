import { Component, type CSSProperties, lazy, type ReactNode, Suspense } from 'react';
import { SIZES } from './sizes';
import './slot.css';

// The five stage scenes. Each export reserves its design box before its scene
// loads: a host with the same aspect ratio as the stage (wide, or compact below
// a 560px column), so nothing shifts when the kit arrives. The kit and each
// scene are loaded on first render, so they sit in their own chunks, away from
// the main bundle. The stage pauses offscreen and shows its poster under
// prefers-reduced-motion (the kit does both).

const HomeScene = lazy(() => import('./HomeStage').then((m) => ({ default: m.HomeStage })));
const ApprovalsScene = lazy(() =>
  import('./ApprovalsStage').then((m) => ({ default: m.ApprovalsStage })),
);
const ChatScene = lazy(() => import('./ChatStage').then((m) => ({ default: m.ChatStage })));
const MailScene = lazy(() => import('./MailStage').then((m) => ({ default: m.MailStage })));
const AgentsScene = lazy(() => import('./AgentsStage').then((m) => ({ default: m.AgentsStage })));

type Size = (typeof SIZES)[keyof typeof SIZES];

/** A failed chunk costs the illustration only, never the page it decorates. */
class SceneBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

function Frame({ label, size, children }: { label: string; size: Size; children: ReactNode }) {
  const style = {
    '--stage-w': `${size.wide.w}px`,
    '--stage-h': `${size.wide.h}px`,
    '--stage-cw': `${size.compact.w}px`,
    '--stage-ch': `${size.compact.h}px`,
  } as CSSProperties;
  return (
    <div className="aiw-slot">
      <div role="img" aria-label={label} className="aiw-host" style={style}>
        <SceneBoundary>
          <Suspense fallback={null}>
            <div aria-hidden="true" className="aiw-scene">
              {children}
            </div>
          </Suspense>
        </SceneBoundary>
      </div>
    </div>
  );
}

export function HomeStage() {
  return (
    <Frame
      label="An agent session proposes a write to src/billing/webhooks.ts. The exact request shows the file and a short diff. Approve is pressed, and the change is written to the session log."
      size={SIZES.HomeStage}
    >
      <HomeScene />
    </Frame>
  );
}

export function ApprovalsStage() {
  return (
    <Frame
      label="One exact approval request: the file, its previous and proposed SHA-256, and its expiry. Approved once, it is marked consumed."
      size={SIZES.ApprovalsStage}
    >
      <ApprovalsScene />
    </Frame>
  );
}

export function ChatStage() {
  return (
    <Frame
      label="A chat question is sent and the answer streams in, under the model that wrote it. Tools are disabled for this chat."
      size={SIZES.ChatStage}
    >
      <ChatScene />
    </Frame>
  );
}

export function MailStage() {
  return (
    <Frame
      label="A unified inbox. A message opens in the reading pane, and a reply draft appears, ready to edit. Nothing is sent."
      size={SIZES.MailStage}
    >
      <MailScene />
    </Frame>
  );
}

export function AgentsStage() {
  return (
    <Frame
      label="An agent card is dragged from the library into the team's workers under the Coordinator, and the worker count rises to three."
      size={SIZES.AgentsStage}
    >
      <AgentsScene />
    </Frame>
  );
}
