// Tiny fake Ollama server used to verify Lolly's tool loop without downloading a model.
// Run: node test/mock-ollama.mjs   (optional: MOCK_PORT=11435)
import http from 'node:http';

const port = Number(process.env.MOCK_PORT ?? 11435);

const send = (res, payload) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
};

http
  .createServer((req, res) => {
    if (req.url === '/api/tags') {
      send(res, { models: [{ name: 'mock-model:latest' }] });
      return;
    }

    if (req.url === '/api/chat' && req.method === 'POST') {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        const last = body.messages?.at(-1);

        if (last?.role === 'tool') {
          send(res, {
            model: body.model,
            message: {
              role: 'assistant',
              content: `Done. Tool reported: ${String(last.content).slice(0, 120)}`,
            },
            done: true,
          });
          return;
        }

        send(res, {
          model: body.model,
          message: {
            role: 'assistant',
            content: 'I will create the file.',
            tool_calls: [
              {
                id: 'call_1',
                function: {
                  name: 'write_file',
                  arguments: {
                    path: 'mock-output.txt',
                    content: 'hello from lolly\n',
                  },
                },
              },
            ],
          },
          done: true,
        });
      });
      return;
    }

    res.writeHead(404);
    res.end('not found');
  })
  .listen(port, '127.0.0.1', () => {
    console.log(`Mock Ollama listening at http://127.0.0.1:${port}`);
  });
