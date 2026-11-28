import { type Act, Collapse, Icon, Stage, States, Swap, Text, Window } from './kit';
import { SIZES } from './sizes';
import './look.css';
import './ApprovalsStage.css';

// One exact request, read before it is decided. The card carries what the
// approval authorizes: the file, the hash it expects to find, the hash of the
// content it writes, and when it lapses. Approving consumes it: the request
// is stamped as used once, and the approval is done.
// Plays on a loop of about 10 seconds. The poster is the consumed request.
//
// Real strings: the header, the file, the two hash readouts, the expiry, the
// two proposed lines, the buttons and the consumed line.

type S = {
  /** Which request is shown: a new one swaps in when the last is closed */
  round: number;
  approved: boolean;
  consumed: boolean;
};

const REST = { wide: { x: 300, y: 350 }, compact: { x: 300, y: 292 } };

const initial: S = { round: 0, approved: false, consumed: false };
const poster: S = { round: 0, approved: true, consumed: true };

async function script(a: Act<S>) {
  await a.wait(900);
  a.mark('approve');
  await a.move({ at: 'approve', x: 0.9, y: 0.5 }, { duration: 1000 });
  await a.wait(280);
  await a.click({ at: 'approve', x: 0.9, y: 0.5 });
  await a.set({ approved: true });
  await a.wait(520);
  a.mark('consumed');
  await a.set({ consumed: true });
  await a.move(REST.wide, { duration: 700 });
  await a.wait(3000);
  // Reset: the consumed request swaps for the next one, waiting. The
  // outgoing copy keeps its consumed look as it fades; the new one starts
  // waiting, so nothing rewinds in view
  await a.set((st) => ({ round: st.round + 1, approved: false, consumed: false }));
  await a.wait(600);
}

const HASH_PREV = '9f3a1c7e…d20b';
const HASH_NEXT = '4be0d52a…71f9';

export function ApprovalsStage() {
  return (
    <Stage
      width={SIZES.ApprovalsStage.wide.w}
      height={SIZES.ApprovalsStage.wide.h}
      compact={{
        below: 560,
        width: SIZES.ApprovalsStage.compact.w,
        height: SIZES.ApprovalsStage.compact.h,
      }}
      initial={initial}
      poster={poster}
      script={script}
      cursor={{ at: REST, style: 'arrow' }}
      className="aiw ap"
    >
      {(s, _rect, layout) => {
        const compact = layout === 'compact';
        return (
          <Window
            title="Approvals"
            toolbar={<span className="aiw-mono ap-count">1 waiting</span>}
            className="ap-win"
          >
            <div className="ap-body">
              <Swap id={s.round}>
                <div className="aiw-card ap-card" data-target="card">
                  <div className="ap-head">
                    <Text className="ap-title">Exact request</Text>
                    <States
                      value={s.consumed ? 'consumed' : 'waiting'}
                      align="end"
                      states={{
                        waiting: (
                          <span className="aiw-badge" data-tone="warning">
                            Waiting
                          </span>
                        ),
                        consumed: (
                          <span className="aiw-badge" data-tone="success">
                            Consumed
                          </span>
                        ),
                      }}
                    />
                  </div>

                  <div className="ap-sub">
                    <span className="aiw-runtime">
                      <span className="aiw-dot" data-runtime="claude" />
                      Claude Code
                    </span>
                    <span className="aiw-mono ap-expires">Expires 18:42</span>
                  </div>

                  <dl className="ap-facts">
                    <dt>File</dt>
                    <dd className="aiw-mono">src/billing/webhooks.ts</dd>
                    <dt>Previous SHA-256</dt>
                    <dd className="aiw-mono">{HASH_PREV}</dd>
                    <dt>Proposed SHA-256</dt>
                    <dd className="aiw-mono">{HASH_NEXT}</dd>
                  </dl>

                  {!compact && (
                    <div className="ap-code aiw-mono">export const RETRY_ATTEMPTS = 4</div>
                  )}

                  <div className="ap-foot">
                    <Collapse open={s.consumed}>
                      <span className="ap-used aiw-mono">
                        <Icon name="check" size={12} />
                        Used once, 18:31
                      </span>
                    </Collapse>
                    <span className="ap-buttons">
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
                            ask: 'Approve exact request',
                            done: 'Approved once',
                          }}
                        />
                      </span>
                    </span>
                  </div>
                </div>
              </Swap>
            </div>
          </Window>
        );
      }}
    </Stage>
  );
}
