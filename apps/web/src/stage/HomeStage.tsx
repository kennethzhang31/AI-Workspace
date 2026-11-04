import { type Act, Bar, Collapse, Icon, Row, Stage, States, Text, Window } from './kit';
import { SIZES } from './sizes';
import './look.css';
import './HomeStage.css';

// The product's core promise, as one session. A coding agent proposes a write
// to one file; the exact request arrives as a card with the path and the short
// diff; the cursor presses Approve; the change lands in the session log.
// Plays on a loop of about 12 seconds. The poster is the payoff: the approved
// request and the line it wrote.
//
// Real strings: the session title, the message, the request header, the path,
// three diff lines, Deny and Approve, the log line and the runtime name.

type S = {
  card: boolean;
  approved: boolean;
  logged: boolean;
};

const REST = { wide: { x: 120, y: 300 }, compact: { x: 300, y: 292 } };

const initial: S = { card: true, approved: false, logged: false };
const poster: S = { card: true, approved: true, logged: true };

async function script(a: Act<S>) {
  await a.wait(1400);
  a.mark('approve');
  await a.move({ at: 'approve', x: 0.9, y: 0.5 }, { duration: 900 });
  await a.wait(260);
  await a.click({ at: 'approve', x: 0.9, y: 0.5 });
  await a.set({ approved: true });
  await a.wait(700);
  a.mark('lands');
  await a.set({ logged: true });
  await a.move(REST.wide, { duration: 700 });
  await a.wait(2600);
  // Reset: the line leaves first, then the request; the approval state is
  // swapped while the card is closed, so nothing rewinds in view
  await a.set({ logged: false });
  await a.wait(280);
  await a.set({ card: false });
  await a.wait(620);
  await a.snap({ approved: false });
  // The next request arrives
  await a.set({ card: true });
  await a.wait(500);
}

function Sessions() {
  return (
    <div className="hs-sessions">
      <div className="hs-caption aiw-caption">Sessions</div>
      <Row
        lead={<span className="aiw-dot" data-runtime="claude" />}
        title={<Bar w={96} h={7} tone={3} />}
        selected
        pad={8}
      />
      <Row
        lead={<span className="aiw-dot" data-runtime="codex" />}
        title={<Bar w={78} h={7} tone={3} />}
        pad={8}
      />
      <Row
        lead={<span className="aiw-dot" data-runtime="claude" />}
        title={<Bar w={64} h={7} tone={3} />}
        pad={8}
      />
    </div>
  );
}

export function HomeStage() {
  return (
    <Stage
      width={SIZES.HomeStage.wide.w}
      height={SIZES.HomeStage.wide.h}
      compact={{ below: 560, width: SIZES.HomeStage.compact.w, height: SIZES.HomeStage.compact.h }}
      initial={initial}
      poster={poster}
      script={script}
      cursor={{ at: REST, style: 'arrow' }}
      className="aiw hs"
    >
      {(s, _rect, layout) => {
        const compact = layout === 'compact';
        return (
          <Window
            title="webhook retry"
            sidebar={compact ? undefined : <Sessions />}
            sidebarWidth={176}
            toolbar={
              compact ? undefined : (
                <span className="aiw-runtime">
                  <span className="aiw-dot" data-runtime="claude" />
                  Claude Code
                </span>
              )
            }
            className="hs-win"
          >
            <div className="hs-thread">
              {!compact && (
                <div className="hs-user">
                  <Text wrap>Retry failed webhook deliveries with backoff.</Text>
                </div>
              )}

              <Collapse open={s.card} reveal="drop">
                <div className="aiw-card hs-card" data-target="card">
                  <div className="hs-card-head">
                    <Text className="hs-card-title">Exact request</Text>
                    <States
                      value={s.approved ? 'done' : 'wait'}
                      align="end"
                      states={{
                        wait: (
                          <span className="aiw-badge" data-tone="warning">
                            Waiting
                          </span>
                        ),
                        done: (
                          <span className="aiw-badge" data-tone="success">
                            Approved once
                          </span>
                        ),
                      }}
                    />
                  </div>
                  <div className="hs-path">
                    <Icon name="file" size={12} />
                    <span className="aiw-mono">src/billing/webhooks.ts</span>
                  </div>
                  <div className="hs-diff aiw-mono">
                    <div className="hs-line" data-kind="del">
                      <span className="hs-sign">-</span>return send(hook)
                    </div>
                    <div className="hs-line" data-kind="add">
                      <span className="hs-sign">+</span>return retry(send, {'{ attempts: 4 }'})
                    </div>
                    <div className="hs-line" data-kind="add">
                      <span className="hs-sign">+</span>
                      {'// backoff: 1s, 2s, 4s, 8s'}
                    </div>
                  </div>
                  <div className="hs-foot">
                    <span className="aiw-btn" data-kind="ghost">
                      Deny
                    </span>
                    <span
                      className="aiw-btn"
                      data-kind="primary"
                      data-target="approve"
                      data-cursor="hand"
                    >
                      <States
                        value={s.approved ? 'done' : 'ask'}
                        states={{
                          ask: 'Approve',
                          done: (
                            <span className="hs-done">
                              <Icon name="check" size={12} />
                              Approved
                            </span>
                          ),
                        }}
                      />
                    </span>
                  </div>
                </div>
              </Collapse>

              <Collapse open={s.logged} reveal="drop" from="below">
                <div className="hs-log aiw-mono" data-target="log">
                  <Icon name="check" size={12} />
                  <span>Wrote src/billing/webhooks.ts</span>
                  <span className="hs-add">+2</span>
                  <span className="hs-del">-1</span>
                </div>
              </Collapse>
            </div>
          </Window>
        );
      }}
    </Stage>
  );
}
