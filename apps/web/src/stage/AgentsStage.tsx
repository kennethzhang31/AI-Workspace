import { type Act, Bar, Collapse, Count, Icon, type Point, Row, Stage, Text, Window } from './kit';
import { SIZES } from './sizes';
import './look.css';
import './AgentsStage.css';

// A team of agents: a library of agent cards, and a team under its
// Coordinator. An agent is dragged from the library into the team's worker
// list; the card is held under the pointer and the list opens to take it; it
// drops in and the worker count rolls up. The reset is the reverse: the new
// worker is removed and the count rolls back.
// Plays on a loop of about 12 seconds. The poster is the team with three workers.
//
// Real strings: the title, the library and team headers, the agent names, the
// Coordinator, the runtime names and the count.

type S = {
  added: boolean;
  /** The held card follows the pointer while it is carried */
  carrying: boolean;
  at: Point;
};

const REST = { wide: { x: 300, y: 352 }, compact: { x: 300, y: 340 } };

const initial: S = { added: false, carrying: false, at: { x: 0, y: 0 } };
const poster: S = { added: true, carrying: false, at: { x: 0, y: 0 } };

async function script(a: Act<S>) {
  await a.wait(900);
  a.mark('grab');
  await a.move({ at: 'lib-reviewer', x: 0.3, y: 0.5 }, { duration: 900 });
  await a.wait(240);
  // The pointer holds the card at the same point it pressed, so the card
  // rides with the hand from the first frame
  const slot = a.rect('slot');
  // The held card starts under the pointer, where the press was
  const lib = a.rect('lib-reviewer');
  a.put({ carrying: true, at: { x: lib.x + lib.width * 0.3, y: lib.y + lib.height / 2 } });
  await a.drag({ x: slot.x + slot.width / 2, y: slot.y + slot.height / 2 }, (at) => a.put({ at }), {
    duration: 1100,
  });
  a.mark('drop');
  await a.set({ carrying: false, added: true });
  await a.move(REST.wide, { duration: 700 });
  await a.wait(2600);
  // Reset: the new worker is removed by its own control, and the count rolls back
  a.mark('remove');
  await a.move({ at: 'remove-reviewer', x: 0.5, y: 0.5 }, { duration: 800 });
  await a.wait(200);
  await a.click({ at: 'remove-reviewer', x: 0.5, y: 0.5 });
  await a.set({ added: false });
  await a.move(REST.wide, { duration: 700 });
  await a.wait(900);
}

function Worker({
  name,
  runtime,
  claude,
  compact,
}: {
  name: string;
  runtime: string;
  claude: boolean;
  compact: boolean;
}) {
  return (
    <Row
      lead={<span className="aiw-dot" data-runtime={claude ? 'claude' : 'codex'} />}
      title={<Text className="ag-name">{name}</Text>}
      subtitle={compact ? undefined : <Text className="ag-runtime">{runtime}</Text>}
      pad={compact ? 8 : 10}
    />
  );
}

export function AgentsStage() {
  return (
    <Stage
      width={SIZES.AgentsStage.wide.w}
      height={SIZES.AgentsStage.wide.h}
      compact={{
        below: 560,
        width: SIZES.AgentsStage.compact.w,
        height: SIZES.AgentsStage.compact.h,
      }}
      initial={initial}
      poster={poster}
      script={script}
      cursor={{ at: REST, style: 'arrow' }}
      className="aiw ag"
    >
      {(s, rect, layout) => {
        const compact = layout === 'compact';
        const count = 2 + (s.added ? 1 : 0);
        const lib = rect('lib-reviewer');
        return (
          <>
            <Window
              title="Team"
              toolbar={<span className="aiw-mono ag-scope">This project's own team</span>}
              className="ag-win"
            >
              <div className="ag-split">
                <div className="ag-library">
                  <div className="ag-head">
                    <span className="aiw-caption">Library</span>
                  </div>
                  <Row
                    data-target="lib-reviewer"
                    data-dragging={s.carrying ? '' : undefined}
                    lead={<span className="aiw-dot" data-runtime="claude" />}
                    title={<Text className="ag-name">Reviewer</Text>}
                    subtitle={compact ? undefined : <Bar w={92} h={6} tone={2} />}
                    pad={10}
                  />
                  {!compact && (
                    <Row
                      lead={<span className="aiw-dot" data-runtime="codex" />}
                      title={<Text className="ag-name">Migrator</Text>}
                      subtitle={compact ? undefined : <Bar w={84} h={6} tone={2} />}
                      pad={10}
                    />
                  )}
                  {!compact && (
                    <Row
                      lead={<span className="aiw-dot" data-runtime="claude" />}
                      title={<Text className="ag-name">Docs</Text>}
                      subtitle={compact ? undefined : <Bar w={70} h={6} tone={2} />}
                      pad={10}
                    />
                  )}
                </div>

                <div className="ag-team">
                  <div className="ag-head">
                    <span className="aiw-caption">Team</span>
                  </div>
                  <div className="aiw-card ag-coord">
                    <span className="aiw-dot" data-runtime="claude" />
                    <Text className="ag-name">Coordinator</Text>
                    <span className="aiw-runtime ag-runtime-tag">Claude Code</span>
                  </div>

                  <div className="ag-head ag-workers-head">
                    <span className="aiw-caption">Workers</span>
                    <span className="ag-count">
                      <Count value={count} />
                    </span>
                  </div>
                  <div className="ag-roster">
                    <div
                      className="ag-slot"
                      data-target="slot"
                      data-over={s.carrying || undefined}
                    />
                    <Collapse open={s.added} reveal="drop">
                      <div className="ag-added" data-target="added">
                        <Row
                          lead={<span className="aiw-dot" data-runtime="claude" />}
                          title={<Text className="ag-name">Reviewer</Text>}
                          subtitle={<Text className="ag-runtime">Claude Code</Text>}
                          pad={10}
                        >
                          <span
                            className="ag-remove"
                            data-target="remove-reviewer"
                            data-cursor="hand"
                          >
                            <Icon name="close" size={12} />
                          </span>
                        </Row>
                      </div>
                    </Collapse>
                    <Worker name="Implementer" runtime="Codex" claude={false} compact={compact} />
                    <Worker name="Tester" runtime="Claude Code" claude compact={compact} />
                  </div>
                </div>
              </div>
            </Window>

            <div
              className="ag-ghost"
              data-on={s.carrying || undefined}
              style={{
                left: s.at.x - lib.width * 0.3,
                top: s.at.y - lib.height / 2,
                width: Math.min(lib.width || 200, 200),
              }}
            >
              <span className="aiw-dot" data-runtime="claude" />
              <Text className="ag-name">Reviewer</Text>
            </div>
          </>
        );
      }}
    </Stage>
  );
}
