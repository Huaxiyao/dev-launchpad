// 截图/演示夹具：持续输出多行日志（stdout + stderr），同时监听一个端口，
// 用于同时演示「实时日志面板」与「健康绿灯」
import http from 'node:http';

const count = Number(process.env.ECHO_LINES || 12);
const service = process.env.ECHO_NAME || 'demo';
const port = Number(process.env.ECHO_PORT || 0);

for (let i = 1; i <= count; i += 1) {
  console.log(`[${service}] 服务已就绪，加载配置模块 module-${i}.js`);
  if (i % 4 === 0) {
    console.error(`[${service}] 警告：资源加载偏慢（${120 + i * 37}ms），建议检查上游依赖`);
  }
}

http.createServer(function (req, res) {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('ok');
}).listen(port, '127.0.0.1', function () {
  console.log(`[${service}] 监听端口 ${this.address().port}`);
});

setInterval(function () {
  console.log(`[${service}] 心跳正常 uptime=${Math.round(process.uptime())}s`);
}, 1500);
