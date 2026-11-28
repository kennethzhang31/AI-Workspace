import { type Act, Avatar, Bar, Collapse, Icon, Row, Stage, Swap, Text, Window } from './kit';
import { SIZES } from './sizes';
import './look.css';
import './MailStage.css';

// A unified inbox: rows from two accounts in one list. A message opens in the
// reading pane; Reply brings up a draft, ready to edit, and nothing is sent.
// Close dismisses it, and the next message opens. Plays on a loop of about
// 12 seconds. The poster is the open message with its draft.
//
// Real strings: the inbox title and account count, the two senders and
// subjects, the opened message's line, the draft, and the buttons.

type S = {
  open: 'a' | 'b';
  reply: boolean;
};

const REST = { wide: { x: 360, y: 384 }, compact: { x: 300, y: 344 } };

const initial: S = { open: 'a', reply: false };
const poster: S = { open: 'b', reply: true };

async function script(a: Act<S>) {
  await a.wait(800);
  a.mark('open');
  await a.move({ at: 'row-b', x: 0.96, y: 0.85 }, { duration: 900 });
  await a.wait(220);
  await a.click({ at: 'row-b', x: 0.96, y: 0.85 });
  await a.set({ open: 'b' });
  await a.wait(900);
  a.mark('reply');
  await a.move({ at: 'reply', x: 0.85, y: 0.5 }, { duration: 800 });
  await a.wait(220);
  await a.click({ at: 'reply', x: 0.85, y: 0.5 });
  await a.set({ reply: true });
  await a.move(REST.wide, { duration: 700 });
  await a.wait(3000);
  // Reset: Close dismisses the draft as the cause, then the first message opens
  a.mark('discard');
  await a.move({ at: 'discard', x: 0.85, y: 0.5 }, { duration: 700 });
  await a.wait(220);
  await a.click({ at: 'discard', x: 0.85, y: 0.5 });
  await a.set({ reply: false });
  await a.wait(560);
  a.mark('back');
  await a.move({ at: 'row-a', x: 0.96, y: 0.85 }, { duration: 800 });
  await a.wait(220);
  await a.click({ at: 'row-a', x: 0.96, y: 0.85 });
  await a.set({ open: 'a' });
  await a.move(REST.wide, { duration: 700 });
  await a.wait(1200);
}

function Pane({ open, reply, compact }: S & { compact: boolean }) {
  if (open === 'a') {
    return (
      <div className="ml-pane">
        <div className="ml-head">
          <Avatar name="Marcus Hale" size={30} />
          <div className="ml-from">
            <Bar w={104} h={8} tone={4} />
            <Bar w={150} h={6} tone={2} style={{ marginTop: 7 }} />
          </div>
          <span className="aiw-mono ml-time">08:14</span>
        </div>
        <div className="ml-body">
          <Bar w="92%" h={6} tone={2} />
          <Bar w="78%" h={6} tone={2} />
          <Bar w="86%" h={6} tone={2} />
          <Bar w="54%" h={6} tone={2} />
        </div>
      </div>
    );
  }
  return (
    <div className="ml-pane">
      <div className="ml-head">
        <Avatar name="Priya Raman" size={30} />
        <div className="ml-from">
          <Text className="ml-name">Priya Raman</Text>
          <Text className="ml-subject">Ledger export is late</Text>
        </div>
        <span className="aiw-mono ml-time">09:42</span>
      </div>
      {!compact && (
        <div className="ml-body">
          <Text className="ml-line" wrap>
            The EU bucket still rejects the nightly run. Can you check it before the close?
          </Text>
        </div>
      )}
      <div className="ml-actions">
        <span className="aiw-btn" data-kind="ghost">
          <Icon name="mail" size={13} />
          Reply
        </span>
        <span className="aiw-btn" data-kind="ghost" data-target="archive">
          <Icon name="archive" size={13} />
          Archive
        </span>
      </div>
      <Collapse open={!reply}>
        <div className="ml-filler" aria-hidden>
          <Bar w="92%" h={6} tone={2} />
          <Bar w="80%" h={6} tone={2} />
          <Bar w="60%" h={6} tone={2} />
        </div>
      </Collapse>
      <Collapse open={reply} reveal="drop">
        <div className="aiw-card ml-draft" data-target="draft">
          <div className="ml-draft-head">
            <span className="aiw-caption">Draft</span>
            <span className="aiw-mono ml-unsent">Not sent</span>
          </div>
          <Text className="ml-draft-text" wrap>
            Thanks Priya. I will check the EU bucket this afternoon and reply before the close.
          </Text>
          <div className="ml-draft-foot">
            <span className="aiw-btn" data-kind="ghost" data-target="discard">
              Close
            </span>
            <span className="aiw-btn" data-kind="primary">
              Send
            </span>
          </div>
        </div>
      </Collapse>
    </div>
  );
}

export function MailStage() {
  return (
    <Stage
      width={SIZES.MailStage.wide.w}
      height={SIZES.MailStage.wide.h}
      compact={{ below: 560, width: SIZES.MailStage.compact.w, height: SIZES.MailStage.compact.h }}
      initial={initial}
      poster={poster}
      script={script}
      cursor={{ at: REST, style: 'arrow' }}
      className="aiw ml"
    >
      {(s, _rect, layout) => {
        const compact = layout === 'compact';
        return (
          <Window
            title="Inbox"
            toolbar={<span className="aiw-mono ml-accounts">2 accounts</span>}
            className="ml-win"
          >
            <div className="ml-split">
              <div className="ml-list">
                <Row
                  data-target="row-a"
                  lead={compact ? undefined : <Avatar name="Marcus Hale" size={26} />}
                  title={<Bar w={100} h={7} tone={4} />}
                  subtitle={compact ? undefined : <Bar w={140} h={6} tone={2} />}
                  meta={<span className="aiw-mono ml-meta">08:14</span>}
                  preview={compact ? undefined : [150, 110]}
                  selected={s.open === 'a'}
                  pad={10}
                />
                <Row
                  data-target="row-b"
                  lead={compact ? undefined : <Avatar name="Priya Raman" size={26} />}
                  title={<Text className="ml-row-name">Priya Raman</Text>}
                  subtitle={
                    compact ? undefined : (
                      <span className="ml-sub">
                        <Text className="ml-row-subject">Ledger export is late</Text>
                      </span>
                    )
                  }
                  meta={<span className="aiw-mono ml-meta">09:42</span>}
                  preview={compact ? undefined : [160, 120]}
                  selected={s.open === 'b'}
                  pad={10}
                />
                {!compact && (
                  <Row
                    lead={<Avatar tone="ink" size={26} />}
                    title={<Bar w={120} h={7} tone={4} />}
                    subtitle={<Bar w={150} h={6} tone={2} />}
                    meta={<span className="aiw-mono ml-meta">Mon</span>}
                    preview={[150, 100]}
                    pad={10}
                  />
                )}
              </div>
              <div className="ml-read">
                <Swap id={s.open}>
                  <Pane open={s.open} reply={s.reply} compact={compact} />
                </Swap>
              </div>
            </div>
          </Window>
        );
      }}
    </Stage>
  );
}
