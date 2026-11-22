import { createServer } from 'node:http';

// Test harness only: never imported by production engine code, never contacts a vendor.
export async function startFakeChatProvider() {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      messages: { role: string; content: string }[];
      tools?: { function: { name: string } }[];
    };
    if (
      req.url !== '/v1/chat/completions' ||
      req.headers.authorization !== 'Bearer fake-test-only' ||
      (body.tools !== undefined && !Array.isArray(body.tools))
    ) {
      res.writeHead(400).end();
      return;
    }
    const last = body.messages.at(-1);
    const prompt = last?.content ?? '';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frame = (delta: object, finish_reason: string | null = null) =>
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\r\n\r\n`,
      );
    // A question about the time asks for the clock tool once, then answers from its result.
    if (last?.role !== 'tool' && prompt.includes('what time') && body.tools?.length) {
      frame({
        tool_calls: [
          {
            index: 0,
            id: 'call_time',
            type: 'function',
            function: { name: 'get_current_time', arguments: '' },
          },
        ],
      });
      frame({ tool_calls: [{ index: 0, function: { arguments: '{}' } }] });
      frame({}, 'tool_calls');
      res.end('data: [DONE]\r\n\r\n');
      return;
    }
    if (last?.role === 'tool') {
      frame({ content: 'The clock says it is now.' });
      frame({}, 'stop');
      res.end('data: [DONE]\r\n\r\n');
      return;
    }
    const delta = (content: string) =>
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\r\n\r\n`,
      );
    delta('Local fake reply 🌍');
    if (prompt.includes('slow')) {
      const timer = setInterval(() => delta(' · partial'), 200);
      res.on('close', () => clearInterval(timer));
    } else {
      const timer = setTimeout(
        () =>
          res.end(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\r\n\r\ndata: [DONE]\r\n\r\n`,
          ),
        300,
      );
      res.on('close', () => clearTimeout(timer));
    }
  });
  server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fake provider port');
  return { server, baseUrl: `http://127.0.0.1:${address.port}/v1` };
}
