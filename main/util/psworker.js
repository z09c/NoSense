'use strict';

/**
 * 常驻 PowerShell 采集进程的客户端。
 * 每轮 spawn 一次 powershell 在这台机器上要 ~6s CPU，所以采集都走这一个进程；
 * 这里负责：行协议收发、按 id 配对、超时、进程意外退出后重启。
 */

var cp = require('child_process');
var path = require('path');

var PS = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe';

var RESTART_DELAY = 5000;
var MAX_RESTARTS = 5;

function Worker(opts) {
  this.script = opts.script;
  this.log = opts.log;
  this.timeoutMs = opts.timeoutMs || 12000;
  this.child = null;
  this.buf = '';
  this.seq = 0;
  this.pending = {};
  this.stopping = false;
  this.restarts = 0;
  this.dead = false;
  this.ready = false;
}

Worker.prototype.start = function () {
  if (this.child || this.dead) return;
  var self = this;
  var args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.script];
  try {
    this.child = cp.spawn(PS, args, { windowsHide: true });
  } catch (e) {
    this.log.error('psworker', '采集进程启动失败: ' + e.message);
    this.dead = true;
    return;
  }
  this.child.stdout.setEncoding('utf8');
  this.child.stdout.on('data', function (chunk) { self.onData(chunk); });
  this.child.stderr.setEncoding('utf8');
  this.child.stderr.on('data', function (chunk) {
    var text = String(chunk).replace(/\s+/g, ' ').slice(0, 200);
    if (text) self.log.warn('psworker', 'stderr: ' + text);
  });
  this.child.on('error', function (e) { self.log.error('psworker', '进程错误: ' + e.message); });
  this.child.on('exit', function (code) { self.onExit(code); });
};

Worker.prototype.onData = function (chunk) {
  this.buf += chunk;
  var idx;
  while ((idx = this.buf.indexOf('\n')) >= 0) {
    var line = this.buf.slice(0, idx).trim();
    this.buf = this.buf.slice(idx + 1);
    if (!line || line.charAt(0) !== '{') continue;   // 跳过 PowerShell 横幅等非 JSON 行
    var msg;
    try { msg = JSON.parse(line); } catch (e) { continue; }
    if (msg.hello) {
      this.ready = true;
      this.restarts = 0;
      this.log.info('psworker', '采集进程就绪 (PowerShell ' + msg.ps + ')');
      continue;
    }
    this.settle(msg.id, msg);
  }
};

Worker.prototype.settle = function (id, msg) {
  var entry = this.pending[id];
  if (!entry) return;
  delete this.pending[id];
  clearTimeout(entry.timer);
  if (msg.ok) entry.cb(null, msg.data);
  else entry.cb(new Error(msg.error || '采集失败'), msg.data);
};

Worker.prototype.onExit = function (code) {
  this.child = null;
  this.ready = false;
  var ids = Object.keys(this.pending);
  for (var i = 0; i < ids.length; i++) {
    var entry = this.pending[ids[i]];
    delete this.pending[ids[i]];
    clearTimeout(entry.timer);
    entry.cb(new Error('采集进程已退出(' + code + ')'));
  }
  if (this.stopping) return;
  this.restarts += 1;
  if (this.restarts > MAX_RESTARTS) {
    this.dead = true;
    this.log.error('psworker', '连续重启 ' + MAX_RESTARTS + ' 次仍失败，系统采集已停用');
    return;
  }
  var self = this;
  this.log.warn('psworker', '采集进程退出(' + code + ')，' + RESTART_DELAY + 'ms 后重启');
  setTimeout(function () { if (!self.stopping) self.start(); }, RESTART_DELAY);
};

Worker.prototype.request = function (cmd, args, cb) {
  var done = typeof args === 'function' ? args : cb;
  var params = typeof args === 'function' ? {} : args;
  if (this.dead) return done(new Error('采集进程已停用'));
  if (!this.child) this.start();
  if (!this.child) return done(new Error('采集进程不可用'));
  var self = this;
  this.seq += 1;
  var id = this.seq;
  var timer = setTimeout(function () {
    delete self.pending[id];
    done(new Error(cmd + ' 超时'));
  }, this.timeoutMs);
  this.pending[id] = { cb: done, timer: timer };
  try {
    this.child.stdin.write(JSON.stringify({ id: id, cmd: cmd, args: params || {} }) + '\n');
  } catch (e) {
    delete this.pending[id];
    clearTimeout(timer);
    done(e);
  }
};

Worker.prototype.stop = function () {
  this.stopping = true;
  if (!this.child) return;
  var child = this.child;
  this.child = null;
  try { child.stdin.write(JSON.stringify({ id: 0, cmd: 'quit' }) + '\n'); child.stdin.end(); } catch (e) { /* 直接杀 */ }
  setTimeout(function () {
    try { if (!child.killed) child.kill('SIGKILL'); } catch (e) { /* 已退出 */ }
  }, 1500);
};

module.exports = { Worker: Worker };
