// Mock LLM API upstream for TokenLense tests. Behavior selected via x-mock header:
//   ok      -> Anthropic-shape JSON with usage
//   sse     -> Anthropic-shape SSE stream, complete
//   sse-die -> SSE stream, socket killed after 3 deltas
//   429     -> rate limit error
//   500     -> server error
//   slow    -> never responds (for client-abort tests)
const http = require('http');

function sseLine(obj) {
  return `event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`;
}

function createMockUpstream() {
  return http.createServer((req, res) => {
    const mode = req.headers['x-mock'] || 'ok';
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      switch (mode) {
        case 'ok':
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'msg_mock_' + Math.random().toString(36).slice(2),
              type: 'message',
              role: 'assistant',
              model: 'claude-mock',
              content: [{ type: 'text', text: 'Hello from mock. This response has surviving value.' }],
              usage: {
                input_tokens: 100,
                output_tokens: 50,
                cache_read_input_tokens: 20,
                cache_creation_input_tokens: 10,
              },
            })
          );
          break;
        case 'sse':
        case 'sse-die': {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            sseLine({
              type: 'message_start',
              message: {
                id: 'msg_mock_' + Math.random().toString(36).slice(2),
                usage: { input_tokens: 200, cache_read_input_tokens: 40, cache_creation_input_tokens: 0 },
              },
            })
          );
          const deltas = ['stream', 'ing ', 'toke', 'ns he', 're'];
          let i = 0;
          const timer = setInterval(() => {
            if (mode === 'sse-die' && i === 3) {
              clearInterval(timer);
              res.destroy();
              return;
            }
            if (i < deltas.length) {
              res.write(sseLine({ type: 'content_block_delta', delta: { type: 'text_delta', text: deltas[i] } }));
              if (i === deltas.length - 1) {
                res.write(sseLine({ type: 'message_delta', usage: { output_tokens: 42 } }));
                res.write(sseLine({ type: 'message_stop' }));
                res.end();
                clearInterval(timer);
              }
              i++;
            }
          }, 20);
          break;
        }
        case '429':
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }));
          break;
        case '500':
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'api_error' } }));
          break;
        case 'slow':
          // never respond; client will abort
          break;
        default:
          res.writeHead(400).end('unknown mock mode');
      }
    });
  });
}

module.exports = { createMockUpstream };
