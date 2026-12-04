// 截图/演示夹具：一个最小的 HTTP 服务，用于展示健康绿灯
import http from 'node:http';

const port = Number(process.env.MINI_PORT || 0);
const server = http.createServer(function (req, res) {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('ok');
});
server.listen(port, '127.0.0.1', function () {
  console.log('mini-http listening on ' + server.address().port);
});
