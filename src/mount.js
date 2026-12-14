'use strict';
// Monta o servidor WebDAV local como pasta no Linux: rclone + FUSE (libfuse3).
// No Windows isto precisava do WinFsp (driver de kernel); no Linux o FUSE é nativo,
// então basta o rclone e o fusermount do sistema.
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ESPERA_MONTAR_MS = 60000;
const INTERVALO_MS = 200;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Um binário do PATH que exista e seja executável. */
function acharBinario(nome) {
  for (const dir of String(process.env.PATH || '').split(':')) {
    if (!dir) continue;
    const p = path.join(dir, nome);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}

/** FUSE utilizável: /dev/fuse acessível e fusermount presente. */
function fusivelOk() {
  try { fs.accessSync('/dev/fuse', fs.constants.R_OK | fs.constants.W_OK); } catch { return false; }
  return !!(acharBinario('fusermount3') || acharBinario('fusermount'));
}

/** Motivo legível quando o FUSE não está utilizável (null quando está tudo certo). */
function problemaFusivel() {
  if (!fs.existsSync('/dev/fuse')) return 'This system has no /dev/fuse: the fuse3 package (or the fuse kernel module) is missing.';
  try { fs.accessSync('/dev/fuse', fs.constants.R_OK | fs.constants.W_OK); }
  catch { return 'No permission to use /dev/fuse. Add your user to the "fuse" group (or fix the /dev/fuse permissions) and sign in again.'; }
  if (!acharBinario('fusermount3') && !acharBinario('fusermount')) return 'fusermount is not installed (package fuse3).';
  return null;
}

// O /proc/self/mountinfo escapa espaço, tab, barra invertida e \n como \040, \011, \134, \012.
const desescapar = (s) => s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));

/** O caminho está montado agora? (comparação pelo campo 5 do mountinfo) */
function isMountPoint(alvo) {
  let real;
  try { real = fs.realpathSync(alvo); } catch { real = path.resolve(alvo); }
  let txt;
  try { txt = fs.readFileSync('/proc/self/mountinfo', 'utf8'); } catch { return false; }
  for (const linha of txt.split('\n')) {
    if (!linha) continue;
    const campos = linha.split(' ');
    if (campos.length < 5) continue;
    if (desescapar(campos[4]) === real) return true;
  }
  return false;
}

/** Pasta padrão da montagem quando a pessoa não escolheu outra. */
function pontoPadrao() { return path.join(os.homedir(), 'Tele2Drive'); }

/**
 * O rclone cria uma pasta de cache por montagem (o endereço muda a cada vez), e as antigas nunca eram
 * reaproveitadas: em versões anteriores isso enchia o disco. Apaga as pastas antigas que não têm
 * nenhum envio pendente ("Dirty"). Devolve {apagados, bytes, mantidas}.
 */
async function limparCacheAntigo(cacheDir, manter) {
  const fsp = fs.promises;
  const r = { apagados: 0, bytes: 0, mantidas: 0 };
  const meta = path.join(cacheDir, 'vfsMeta'), dados = path.join(cacheDir, 'vfs');
  let pastas = [];
  try { pastas = await fsp.readdir(dados); } catch { return r; }
  const tamanho = async (d) => { let t = 0; try { for (const e of await fsp.readdir(d, { withFileTypes: true, recursive: true })) if (e.isFile()) { try { t += (await fsp.stat(path.join(e.parentPath || e.path, e.name))).size; } catch {} } } catch {} return t; };
  const temPendente = async (d) => {
    try {
      for (const e of await fsp.readdir(d, { withFileTypes: true, recursive: true })) {
        if (!e.isFile()) continue;
        const txt = await fsp.readFile(path.join(e.parentPath || e.path, e.name), 'utf8').catch(() => '');
        if (/"Dirty":\s*true/.test(txt)) return true;
      }
    } catch {}
    return false;
  };
  for (const p of pastas) {
    if (manter && p === manter) continue;
    if (await temPendente(path.join(meta, p))) { r.mantidas++; continue; }
    r.bytes += await tamanho(path.join(dados, p));
    await fsp.rm(path.join(dados, p), { recursive: true, force: true }).catch(() => {});
    await fsp.rm(path.join(meta, p), { recursive: true, force: true }).catch(() => {});
    r.apagados++;
  }
  return r;
}

class Mounter {
  constructor({ rclonePath, cacheDir, log }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    this.proc = null;
    this.mode = null;
    this.ponto = null;
  }

  _emptyConf() { const p = path.join(this.cacheDir, 'rclone-vazio.conf'); if (!fs.existsSync(p)) fs.writeFileSync(p, ''); return p; }

  hasRclone() { return !!this.rclonePath && fs.existsSync(this.rclonePath); }

  /** Checagens que valem a pena antes de tentar montar: erro claro em vez de "mount failed". */
  verificar() {
    if (!this.hasRclone()) throw new Error('rclone was not found. Install it with "sudo pacman -S rclone" (or keep the binary in the app\'s vendor folder).');
    const p = problemaFusivel();
    if (p) throw new Error(p);
  }

  async mount({ ponto, port, token, label, cacheSizeGB, comCache }) {
    this.verificar();
    ponto = path.resolve(String(ponto || '').trim() || pontoPadrao());
    fs.mkdirSync(ponto, { recursive: true });
    // Montagem morta de uma execução anterior (o app foi morto sem desmontar): o kernel mantém o
    // ponto registrado e qualquer acesso dá "Transport endpoint is not connected". Limpa antes.
    if (isMountPoint(ponto)) {
      let vivo = true;
      try { await fs.promises.readdir(ponto); } catch { vivo = false; }
      if (!vivo) {
        const fm = acharBinario('fusermount3') || acharBinario('fusermount');
        if (fm) { await this._run(fm, ['-uz', ponto]); await sleep(500); }
        if (!isMountPoint(ponto)) this.log('Cleaned up a dead mount left behind at', ponto);
      }
      if (isMountPoint(ponto)) throw new Error(`${ponto} is already a mount point. Unmount it first.`);
    }
    // uma pasta com arquivos dentro esconderia tudo atrás da montagem
    const dentro = await fs.promises.readdir(ponto).catch(() => []);
    if (dentro.length) throw new Error(`${ponto} is not empty. Pick an empty folder (or a new one) as the mount point.`);

    const tmpRclone = path.join(this.cacheDir, 'tmp');
    fs.mkdirSync(tmpRclone, { recursive: true });

    const args = [
      'mount', ':webdav:', ponto,
      `--webdav-url=http://127.0.0.1:${port}/`,
      `--webdav-bearer-token=${token}`,
      '--webdav-vendor=other',
      `--temp-dir=${tmpRclone}`,
      // Padrão: envio direto (cache desligado). A cópia vai direto para o Telegram, sem gravar
      // nada no disco local. "Com cache" (opção) guarda cópias no disco e permite editar arquivos.
      ...(comCache ? ['--vfs-cache-mode=full', `--vfs-cache-max-size=${cacheSizeGB || 10}G`, '--vfs-cache-max-age=168h', '--vfs-write-back=3s'] : ['--vfs-cache-mode=off']),
      '--vfs-read-chunk-size=16M',
      '--vfs-read-chunk-size-limit=256M',
      '--buffer-size=1M', // ícones/miniaturas leem pouco: não puxar 16 MB adiantados de cada arquivo
      '--dir-cache-time=10s',
      '--poll-interval=0',
      '--timeout=2h',
      '--contimeout=30s',
      '--low-level-retries=20',
      '--transfers=2',
      `--cache-dir=${this.cacheDir}`,
      '--umask=022',
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._emptyConf()}`,
    ];
    this.log('Mounting with rclone at', ponto, comCache ? '(with disk cache)' : '(direct upload, no disk cache)');
    const proc = spawn(this.rclonePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Belt and braces: some rclone code paths use os.TempDir() instead of --temp-dir.
      env: { ...process.env, TMPDIR: tmpRclone },
    });
    this.proc = proc;
    let lastErr = '';
    // avisos normais do modo direto (alguns programas tentam reservar o tamanho do arquivo antes de copiar)
    const RUIDO = /can't change size without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common/i;
    const onData = (d) => { for (const s of d.toString().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) { if (RUIDO.test(s)) continue; lastErr = s; this.log('[rclone]', s); } };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false;
    proc.on('exit', (code) => { exited = true; this.log('rclone exited with code', code); if (this.proc === proc) { this.proc = null; this.mode = null; this.ponto = null; if (this.onUnexpectedExit) this.onUnexpectedExit(code); } });
    proc.on('error', (e) => { exited = true; lastErr = e.message; this.log('rclone could not start:', e.message); });

    for (let i = 0; i < ESPERA_MONTAR_MS / INTERVALO_MS; i++) {
      if (exited) throw new Error('rclone could not mount: ' + (lastErr || 'the process exited'));
      if (isMountPoint(ponto)) { this.mode = 'rclone'; this.ponto = ponto; return { mode: 'rclone', ponto }; }
      await sleep(INTERVALO_MS);
    }
    await this.unmount();
    throw new Error('Timed out waiting for the mount to appear. ' + lastErr);
  }

  _run(cmd, args) {
    return new Promise((resolve) => execFile(cmd, args, { timeout: 15000 }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout) + String(stderr) })));
  }

  async unmount() {
    const ponto = this.ponto;
    // solta a referência ANTES de desmontar: quando o fusermount desmonta, o rclone sai sozinho e o
    // handler de saída não pode achar que foi uma queda inesperada.
    const p = this.proc;
    this.proc = null;
    if (ponto && isMountPoint(ponto)) {
      const fm = acharBinario('fusermount3') || acharBinario('fusermount');
      if (fm) {
        let r = await this._run(fm, ['-u', ponto]);
        if (!r.ok || isMountPoint(ponto)) {
          // algo ainda segura a pasta (um programa aberto dentro dela): desmonta preguiçoso
          r = await this._run(fm, ['-uz', ponto]);
          if (!r.ok) this.log('fusermount:', r.out.trim());
        }
      }
    }
    if (p) {
      try { p.kill('SIGTERM'); } catch {}
      // garante que o processo saiu (senão o FUSE fica pendurado)
      const saiu = await Promise.race([
        new Promise((r) => p.once('exit', () => r(true))),
        sleep(3000).then(() => false),
      ]);
      if (!saiu) { try { p.kill('SIGKILL'); } catch {} }
    }
    this.mode = null;
    this.ponto = null;
  }
}

module.exports = { Mounter, fusivelOk, problemaFusivel, isMountPoint, pontoPadrao, limparCacheAntigo, acharBinario };
