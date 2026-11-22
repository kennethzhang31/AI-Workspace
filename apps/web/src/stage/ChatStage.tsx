import { type Act, Collapse, Stage, Stream, Text, Window } from './kit';
import { SIZES } from './sizes';
import './look.css';
import './ChatStage.css';

// An assistant answering in a chat window, with no tools: a question is typed
// and sent; it lands in the thread; Thinking shows for a beat; the answer
// streams in word by word, under the model it ran on in mono. The composer
// says plainly that tools are off. Plays once; the poster is the finished
// answer.
//
// Real strings: the title, the question, Thinking, the answer, the model
// chip, the composer placeholder and the tools line.

const Q = 'Retry with backoff, or a dead letter queue?';
const A =
  'Retries wait longer after each failed attempt, so a flaky endpoint can recover. A dead letter queue holds what still fails, so it can be replayed.';
const WORDS = A.split(' ').length;

type S = {
  draft: string;
  sent: boolean;
  phase: 'idle' | 'thinking' | 'answer';
  words: number;
};

const initial: S = { draft: '', sent: false, phase: 'idle', words: 0 };
const poster: S = { draft: '', sent: true, phase: 'answer', words: WORDS };

async function script(a: Act<S>) {
  await a.wait(700);
  a.mark('type');
  await a.type('draft', Q, { interval: 30 });
  await a.wait(360);
  a.mark('send');
  a.put({ sent: true, draft: '' });
  await a.wait(420);
  a.put({ phase: 'thinking' });
  await a.wait(1000);
  a.mark('stream');
  a.put({ phase: 'answer' });
  for (let i = 1; i <= WORDS; i++) {
    a.put({ words: i });
    await a.wait(42);
  }
  await a.wait(2800);
  // Reset: the answer and the question leave in reverse, then the state is
  // set while they are closed
  a.put({ phase: 'idle' });
  await a.wait(600);
  a.put({ sent: false });
  await a.wait(700);
  await a.snap({ words: 0, draft: '' });
  await a.wait(300);
}

export function ChatStage() {
  return (
    <Stage
      width={SIZES.ChatStage.wide.w}
      height={SIZES.ChatStage.wide.h}
      compact={{ below: 560, width: SIZES.ChatStage.compact.w, height: SIZES.ChatStage.compact.h }}
      initial={initial}
      poster={poster}
      script={script}
      play="once"
      className="aiw ch"
    >
      {(s, _rect, layout) => (
        <Window
          title={layout === 'compact' ? undefined : 'Chat'}
          toolbar={
            <span className="aiw-btn" data-kind="ghost">
              New chat
            </span>
          }
          className="ch-win"
        >
          <div className="ch-body">
            <div className="ch-thread">
              <Collapse open={s.sent} reveal="drop" from="below">
                <div className="ch-q">
                  <Text>{Q}</Text>
                </div>
              </Collapse>

              <Collapse open={s.phase === 'thinking'}>
                <Text className="ch-thinking">Thinking</Text>
              </Collapse>

              <Collapse open={s.phase === 'answer'}>
                <div className="ch-a">
                  <Stream className="ch-stream" text={A} count={s.words} />
                  <div className="ch-meta">
                    <span className="aiw-mono ch-model" data-on={s.words >= WORDS || undefined}>
                      Configured model · Saved
                    </span>
                  </div>
                </div>
              </Collapse>
            </div>

            <div className="ch-composer">
              <div className="ch-field">
                <span className="ch-placeholder" data-on={!s.draft || undefined}>
                  Message
                </span>
                <span className="ch-draft" data-typing>
                  {s.draft}
                </span>
                <span className="ch-caret" data-on={!!s.draft || undefined} />
              </div>
              <div className="ch-tools aiw-mono">Read-only tools · No repository access</div>
            </div>
          </div>
        </Window>
      )}
    </Stage>
  );
}
