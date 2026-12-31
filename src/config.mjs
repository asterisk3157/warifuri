// warifuri's settings: one list, and the reading of them.
//
// Every setting has a WARIFURI_ name. Its value comes from the first of: the command-line
// flag, the real environment, the settings files in the data directory (secrets.env over
// warifuri.env), the default. The data directory itself (WARIFURI_HOME) comes only from the
// flag, the environment or the default, since the files live in it. A secret may instead be
// given as <NAME>_FILE=<path>; the file is read and one trailing newline is dropped.
//
// SETTINGS is the only list. Startup validation, `warifuri init` (the template),
// `warifuri config` (the report) and docs/configuration.md (the table) all come from it.
// Reading never changes process.env.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { gateAddress } from './desk/logins.mjs';
import { parseWhen, parseNight } from './secretary/schedule.mjs';
import { parseCameras, checkCameraAuth } from './server/cameras.mjs';

export const SETTINGS_FILE = 'warifuri.env';
export const SECRETS_FILE = 'secrets.env';

const LEDGER = ['import', 'key', 'backup', 'oauth', 'serve', 'connect', 'secretary'];
const SECRETARY = ['serve', 'secretary'];
const CLIENT = ['connect', 'hook', 'origin'];
const GOOGLE = ['serve', 'secretary', 'google'];

const httpUrl = (v) => {
  try {
    const u = new URL(v);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'must start with http:// or https://';
    return u.search || u.hash || u.username || u.password ? 'must be a plain URL, with no query or login' : null;
  } catch {
    return 'is not a URL';
  }
};

// name: the variable. flag: the command-line override, if any. about: Japanese, for the
// template and the documentation. def: the default (a function of the data directory, or a
// string), and defText how the documentation shows it. secret: kept in secrets.env and masked.
// path: a file path; a relative one in a settings file is read from the data directory.
// commands: the commands that read it. check: returns what is wrong with a value, or null.
// section: 'client' for the settings of a machine that uses a server (connect and the hook),
// 'secretary' for the secretary's schedule.
export const SETTINGS = [
  {
    name: 'WARIFURI_HOME',
    flag: 'home',
    about: 'データのフォルダ。設定ファイルとデータベースを置く。設定ファイルの中では書けない',
    def: () => path.join(os.homedir(), '.warifuri'),
    defText: '~/.warifuri',
    path: true,
    commands: ['すべて'],
  },
  {
    name: 'WARIFURI_DB',
    flag: 'db',
    about: 'データベースの SQLite のファイル',
    def: (home) => path.join(home, 'ledger.sqlite'),
    defText: 'WARIFURI_HOME/ledger.sqlite',
    path: true,
    commands: LEDGER,
  },
  {
    name: 'WARIFURI_HOST',
    flag: 'host',
    about: '待ち受けるアドレス。この機械の外から受けるときだけ変える',
    def: '127.0.0.1',
    commands: SECRETARY,
  },
  {
    name: 'WARIFURI_PORT',
    flag: 'port',
    about: '待ち受けるポート',
    def: '8787',
    commands: ['serve', 'connect', 'secretary'],
    check: (v) => (/^\d+$/.test(v) && Number(v) <= 65535 ? null : 'must be a number from 0 to 65535'),
  },
  {
    name: 'WARIFURI_PUBLIC_URL',
    flag: 'public-url',
    about: 'ハーネスから見えるサーバーの URL。https で始まり、道を含まない。GitHub のログインに要る',
    commands: ['serve'],
  },
  {
    name: 'WARIFURI_OPERATOR_CONTACT',
    about: 'プライバシーポリシー(/privacy)に載せる、運営者への問い合わせ先。メールアドレスか URL。空なら「このサーバーの運営者」と書く',
    commands: ['serve'],
  },
  {
    name: 'WARIFURI_GITHUB_USER',
    flag: 'github-user',
    about: 'ログインしてよい人の GitHub のユーザー名。GitHub のログインに要る',
    commands: ['serve'],
  },
  {
    name: 'WARIFURI_GITHUB_ID',
    about: 'ログインしてよい人の GitHub の数値の ID。空なら最初のログインで覚える',
    commands: ['serve'],
  },
  {
    name: 'WARIFURI_GITHUB_CLIENT_ID',
    about: 'GitHub の OAuth App の Client ID。GitHub のログインに要る',
    commands: ['serve'],
  },
  {
    name: 'WARIFURI_GITHUB_CLIENT_SECRET',
    about: 'GitHub の OAuth App の Client Secret。GitHub のログインに要る',
    secret: true,
    commands: ['serve'],
  },
  {
    name: 'WARIFURI_GITHUB_WEBHOOK_SECRET',
    about: 'GitHub の Webhook の Secret。設定すると、/api/github/webhook で PR と Issue の変化を受け取る。GitHub のログインとは別に使える',
    secret: true,
    commands: ['serve'],
  },
  {
    name: 'WARIFURI_TRUST_PROXY',
    flag: 'trust-proxy',
    about: '同じ機械のトンネルや逆プロキシを信じる範囲(loopback や段数)。回数の制限を呼び出し元ごとに数えるために使う',
    commands: ['serve'],
  },
  {
    name: 'WARIFURI_REDIRECT_HOSTS',
    about: 'ログインのあとに戻してよい https の先。claude.ai と claude.com に足す。カンマ区切り',
    commands: ['serve'],
  },
  {
    name: 'WARIFURI_SERVER_URL',
    flag: 'url',
    section: 'client',
    about: '使う機械から見たサーバーの URL。/mcp は付けない。connect が書き、タスク確認のフックが読む',
    commands: [...CLIENT, 'mac-screen', 'mac-admin', 'screen-wait'],
    check: httpUrl,
  },
  {
    name: 'WARIFURI_DEVICE_KEY_FILE',
    section: 'client',
    about: 'このデバイスのシークレットを1行で置くファイル。本人だけが読めるようにする。connect が書き、タスク確認のフックが読む',
    def: (home) => path.join(home, 'device.key'),
    defText: 'WARIFURI_HOME/device.key',
    path: true,
    commands: [...CLIENT, 'mac-screen', 'mac-admin', 'screen-wait'],
  },
  {
    name: 'WARIFURI_SERVER_DEVICES',
    about: 'サーバーの機械で動くほかのプログラムのデバイスの名前(カンマ区切り)。Web 画面のデバイスの一覧に出さない。秘書のデバイスは書かなくても出ない',
    commands: ['serve'],
    check: (v) => (v.split(',').every((t) => /^[A-Za-z0-9._-]{1,64}$/.test(t.trim())) ? null : 'must be device names, comma-separated'),
  },
  {
    name: 'WARIFURI_GATE',
    section: 'client',
    about: 'タスク確認。off にすると、作業中のタスクがなくても編集を止めない',
    def: 'on',
    commands: ['hook'],
    check: (v) => (v === 'on' || v === 'off' ? null : 'must be on or off'),
  },
  {
    name: 'WARIFURI_STOP',
    section: 'client',
    about: '作業の終わりの確認。エージェントが作業を終えるとき、持ったままのタスクがあれば、会話ごとに一度だけ、閉じるか手放すよう伝える。off にすると伝えない',
    def: 'on',
    commands: ['hook'],
    check: (v) => (v === 'on' || v === 'off' ? null : 'must be on or off'),
  },
  {
    name: 'WARIFURI_CAPTURE',
    section: 'client',
    about: '書き漏れの確認。ユーザーの最後の発言に日付や締切の言葉があり、そのあと warifuri に何も書いていなければ、エージェントが返事を終えるときに、発言ごとに一度だけ、台帳に書くよう伝える。Claude Code だけで動く。off にすると伝えない',
    def: 'on',
    commands: ['hook'],
    check: (v) => (v === 'on' || v === 'off' ? null : 'must be on or off'),
  },
  {
    name: 'WARIFURI_BRIEF',
    section: 'client',
    about: '会話の始めの要点。エージェントとの会話が作業フォルダで始まるとき、持っているタスク、ナレッジの目次、人の一覧を渡す。off にすると渡さない',
    def: 'on',
    commands: ['hook'],
    check: (v) => (v === 'on' || v === 'off' ? null : 'must be on or off'),
  },
  {
    name: 'WARIFURI_CALENDAR_CLAUDE',
    section: 'client',
    about: 'この機械の Claude Code がカレンダーを触る道。connector はハーネスのカレンダーのコネクタや MCP を使う。gcp はそれらを使わず(カレンダーのツールはフックで止める)、warifuri を通して予定を読み書きする。warifuri が自分の Google の資格情報で触る道は次の版で作る。ハーネスのアカウントが、カレンダーを使う Google のアカウントと違うときに使う',
    def: 'connector',
    commands: CLIENT,
    check: (v) => (v === 'connector' || v === 'gcp' ? null : 'must be connector or gcp'),
  },
  {
    name: 'WARIFURI_CALENDAR_CODEX',
    section: 'client',
    about: 'この機械の Codex がカレンダーを触る道。connector はハーネスのカレンダーのコネクタや MCP を使う。gcp はそれらを使わず(カレンダーのツールはフックで止める)、warifuri を通して予定を読み書きする。warifuri が自分の Google の資格情報で触る道は次の版で作る。ハーネスのアカウントが、カレンダーを使う Google のアカウントと違うときに使う',
    def: 'connector',
    commands: CLIENT,
    check: (v) => (v === 'connector' || v === 'gcp' ? null : 'must be connector or gcp'),
  },
  {
    name: 'WARIFURI_SECRETARY',
    section: 'secretary',
    about: '秘書の定時の仕事。on にすると、serve が決まった時刻に秘書(claude -p)を起こす。outside にすると、秘書の役を WARIFURI_SECRETARY_OUTSIDE_DEVICE の外の AI に渡し、serve は claude を起こさず、AI の要らない仕事(締切と誕生日の知らせ、毎晩の枠入れ、エージェントからの予定の頼み)だけを行う。warifuri secretary enable、disable、outside が書く',
    def: 'off',
    commands: SECRETARY,
    check: (v) => (['on', 'off', 'outside'].includes(v) ? null : 'must be on, off or outside'),
  },
  {
    name: 'WARIFURI_SECRETARY_OUTSIDE_DEVICE',
    section: 'secretary',
    about: '秘書の役を持つ外の AI のデバイスの名前(WARIFURI_SECRETARY=outside のとき)。見せる範囲(key scope)の付いていない、すでにあるデバイスだけを書ける。warifuri secretary outside が書く',
    commands: SECRETARY,
    check: (v) => (/^[A-Za-z0-9._-]{1,64}$/.test(v) ? null : 'must be 1-64 letters, digits, . _ -'),
  },
  {
    name: 'WARIFURI_SECRETARY_NIGHTLY',
    section: 'secretary',
    about: '毎晩の見張りと組み直しの時刻。HH:MM で毎日、曜日を前に付けると(mon,thu 23:00)その曜日だけ。off で止める',
    def: '23:00',
    commands: SECRETARY,
    check: (v) => parseWhen(v).error ?? null,
  },
  {
    name: 'WARIFURI_SECRETARY_MORNING',
    section: 'secretary',
    about: '朝の時刻。秘書との会話に「朝の時間です」を送り、会話の秘書が朝の言葉を書いて質問する。書き方は WARIFURI_SECRETARY_NIGHTLY と同じ',
    def: '07:00',
    commands: SECRETARY,
    check: (v) => parseWhen(v).error ?? null,
  },
  {
    name: 'WARIFURI_SECRETARY_INBOX',
    section: 'secretary',
    about: '受信箱の整理の時刻。書き方は WARIFURI_SECRETARY_NIGHTLY と同じ。毎晩の仕事と同じ時刻なら、その終わりを待って動く',
    def: 'sun 23:00',
    commands: SECRETARY,
    check: (v) => parseWhen(v).error ?? null,
  },
  {
    name: 'WARIFURI_SECRETARY_WEEKLY',
    section: 'secretary',
    about: '週の完了確認の時刻。秘書との会話に「週の完了確認の時間です」を送り、会話の秘書が、開いたタスクのうち終わっていそうなものを根拠つきで本人に確かめる。書き方は WARIFURI_SECRETARY_NIGHTLY と同じ。夜の時間帯には送らない',
    def: 'sun 10:00',
    commands: SECRETARY,
    check: (v) => parseWhen(v).error ?? null,
  },
  {
    name: 'WARIFURI_SECRETARY_SYNC',
    section: 'secretary',
    about: 'カレンダーの同期の間隔。every 60m のように書く(15m から 24h、0時から数える)。書き方は WARIFURI_SECRETARY_NIGHTLY の時刻でもよい。秘書にカレンダーを渡していないときは動かない。夜の時間帯には動かない',
    def: 'every 60m',
    commands: SECRETARY,
    check: (v) => parseWhen(v).error ?? null,
  },
  {
    name: 'WARIFURI_SECRETARY_NIGHT',
    section: 'secretary',
    about: '夜の時間帯(HH:MM-HH:MM)。秘書はこのあいだ人を呼び出さず、報告に書く',
    def: '23:00-07:00',
    commands: SECRETARY,
    check: (v) => parseNight(v).error ?? null,
  },
  {
    name: 'WARIFURI_BIRTHDAY_NOTICE_DAYS',
    section: 'secretary',
    about: '誕生日の何日前に、秘書の会話と Discord に知らせるか。好きなもの、苦手なもの、前にあげた誕プレを添える。0 で知らせない',
    def: '14',
    commands: SECRETARY,
    check: (v) => (/^\d+$/.test(v) && Number(v) <= 60 ? null : 'must be a number of days from 0 to 60'),
  },
  {
    name: 'WARIFURI_BIRTHDAY_NOTICE_PROFILES',
    section: 'secretary',
    about: '誕生日を知らせる人のプロフィール(カンマ区切り)。all にすると、すべての人',
    def: '友人',
    commands: SECRETARY,
    check: (v) => (v.split(',').every((t) => t.trim() !== '') ? null : 'must be profile names, comma-separated, or all'),
  },
  {
    name: 'WARIFURI_SECRETARY_TIMEOUT',
    section: 'secretary',
    about: '秘書の1回の仕事の上限(分)。超えたら止める',
    def: '20',
    commands: SECRETARY,
    check: (v) => (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 240 ? null : 'must be a number of minutes from 1 to 240'),
  },
  {
    name: 'WARIFURI_SECRETARY_CALENDAR_TOOLS',
    section: 'secretary',
    about: '秘書に渡すカレンダーの MCP のツール(mcp__<サーバーの名前> の形、カンマ区切り)。書くと、この機械の claude に登録したほかの MCP サーバーも読み込み、そのうちここに書いたものだけを使わせる。空なら warifuri だけ',
    commands: SECRETARY,
    check: (v) => (v.split(',').every((t) => /^mcp__[A-Za-z0-9_.-]+(__[A-Za-z0-9_.*-]+)?$/.test(t.trim())) ? null : 'must be MCP tool names such as mcp__calendar, comma-separated'),
  },
  {
    name: 'WARIFURI_SECRETARY_TOOLS',
    section: 'secretary',
    about: '秘書に渡す外の道具と、その範囲(mcp__<サーバーの名前>=範囲 の形、カンマ区切り)。範囲は read(読むツールだけ。書くツールはフックで止める)、own(warifuri が作ったものだけ書く)、write(書ける。外に出すときは毎回聞く)。own と write の違いは手引きで守る。書くと、この機械の claude に登録したほかの MCP サーバーも読み込み、そのうちここに書いたものだけを使わせる',
    commands: SECRETARY,
    check: (v) => (v.split(',').every((t) => /^mcp__[A-Za-z0-9_.-]+(__[A-Za-z0-9_.*-]+)?=(read|own|write)$/.test(t.trim())) ? null : 'must be MCP tool names with a scope, such as mcp__gmail=read, comma-separated'),
  },
  {
    name: 'WARIFURI_SECRETARY_DEVICE',
    section: 'secretary',
    about: '秘書が書くときのデバイスの名前。同じ名前のデバイスがほかで使われているときに変える',
    def: 'secretary',
    commands: SECRETARY,
    check: (v) => (/^[A-Za-z0-9._-]{1,64}$/.test(v) ? null : 'must be 1-64 letters, digits, . _ -'),
  },
  {
    name: 'WARIFURI_SECRETARY_CONNECTORS',
    section: 'secretary',
    about: 'claude.ai のコネクタ(Gmail、カレンダーなど)を秘書にも使わせるか。既定の off では、claude を ENABLE_CLAUDEAI_MCP_SERVERS=false で起こす。カレンダーを渡すときだけ、考えたうえで on にする',
    def: 'off',
    commands: SECRETARY,
    check: (v) => (v === 'on' || v === 'off' ? null : 'must be on or off'),
  },
  {
    name: 'WARIFURI_PREP_DAILY',
    about: '1台のデバイスが1日に書く下調べの数の目安。prep_candidates が今日の残りを返し、超えたら「今日はここまで」と伝える。止めはしない',
    def: '8',
    commands: ['serve'],
    check: (v) => (/^\d+$/.test(v) && Number(v) <= 100 ? null : 'must be a whole number from 0 to 100'),
  },
  {
    name: 'WARIFURI_TRANSIT',
    about: '移動の予定の経路を電車で調べる。yahoo にすると、時間割が、最寄り駅(places の station)のある場所どうしの移動を Yahoo!乗換案内で検索し、予定に間に合う電車の時刻と乗り換えを使う。検索は時間割を作るたびに移動1件につき1回で、結果は6時間おぼえておく。読めなかったときは設定の移動時間に戻す',
    def: 'off',
    commands: ['serve'],
    check: (v) => (v === 'yahoo' || v === 'off' ? null : 'must be yahoo or off'),
  },
  {
    name: 'WARIFURI_MONITOR_URL',
    about: '自宅サーバーの監視(Prometheus)の URL。設定すると、サーバーの画面のパフォーマンスと一覧が使える。http か https で始まり、道を含まない',
    commands: ['serve'],
    check: (v) => (/^https?:\/\/[^/\s]+\/?$/.test(v) ? null : 'must be an http(s) URL with no path'),
  },
  {
    name: 'WARIFURI_MONITOR_STEP',
    about: 'サーバーの画面のグラフの点の間隔(秒)。監視(Prometheus)が自分のスクレイプ間隔を答えるときは、そちらを使う。答えないときだけ、この値を使う',
    def: '5',
    commands: ['serve'],
    check: (v) => (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 60 ? null : 'must be a whole number of seconds from 1 to 60'),
  },
  {
    name: 'WARIFURI_MONITOR_ALIASES',
    about: '監視の中で同じ機械が別の名前で呼ばれるときの対応。Proxmox の名前=node_exporter の名前を、カンマ区切りで書く(nas=nas-01)',
    commands: ['serve'],
  },
  {
    name: 'WARIFURI_CAMERAS',
    about: '部屋に置いたカメラ。表示名=URL#ストリームの名前 を、カンマ区切りで書く(部屋=http://192.0.2.10:1984#room)。URL は go2rtc の場所で、warifuri のサーバーから届く番地にする。映像は warifuri が中継し、ログインした人だけが Web 画面のカメラのタブで見られる。保存はしない',
    commands: ['serve'],
    check: (v) => parseCameras(v).error,
  },
  {
    name: 'WARIFURI_CAMERA_AUTH',
    about: 'カメラ(go2rtc)の Basic 認証。user:password の形で、すべてのカメラに使う。warifuri が中継するときだけ送り、ブラウザには渡さない',
    secret: true,
    commands: ['serve'],
    check: checkCameraAuth,
  },
  {
    name: 'WARIFURI_DESK_MCP',
    about: 'デスク(秘書がブラウザで調べものをする作業用の機械)のブラウザの道具(Playwright MCP)の場所。http://localhost:ポート/mcp の形で、ssh の転送などでこの機械の中に届くようにする。設定すると、秘書が desk の道具で用事を頼める。用事は、ブラウザの道具だけを持つ別の claude(作業役)が行う',
    commands: ['serve'],
    check: (v) => (/^http:\/\/localhost:\d{1,5}\/\S*$/.test(v) ? null : 'must be http://localhost:<port>/<path>'),
  },
  {
    name: 'WARIFURI_DESK_MODEL',
    about: 'デスクの作業役の claude のモデル',
    def: 'sonnet',
    commands: ['serve'],
    check: (v) => (/^[A-Za-z0-9._\[\]-]{1,64}$/.test(v) ? null : 'must be a model name'),
  },
  {
    name: 'WARIFURI_DESK_VNC',
    about: 'デスクの画面(KasmVNC)の場所。http://127.0.0.1:ポート の形で、この機械の中に届くようにする。WARIFURI_DESK_OWNER_AUTH と WARIFURI_DESK_VIEWER_AUTH と一緒に設定すると、Web 画面のデスクのタブで画面を見て、引き継げる',
    commands: ['serve'],
    check: (v) => (/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/?$/.test(v) ? null : 'must be http://127.0.0.1:<port>'),
  },
  {
    name: 'WARIFURI_DESK_GATE',
    about: 'デスクのログインの窓口の場所。127.0.0.1:ポート の形で、ssh の転送などでこの機械の中に届くようにする。設定すると、秘書がログインの要る用事を頼めて、ユーザーが Web 画面でパスキー(Face ID など)を使って1回ずつ許可する。パスワードは warifuri を通らない',
    commands: ['serve'],
    check: (v) => (gateAddress(v) ? null : 'must be 127.0.0.1:<port>'),
  },
  {
    name: 'WARIFURI_SCREEN_MAC_URL',
    about: 'デスクから開く Mac の画面のページ。https://ホスト名:ポート の形で、Mac の warifuri mac-screen が tailscale serve で出す。サーバーと Mac の両方に、同じ値を書く。WARIFURI_SCREEN_MAC_DEVICE と一緒に設定するまで、Mac の画面は開けない',
    commands: ['serve', 'mac-screen'],
    check: (v) => (/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/?$/.test(v) ? null : 'must be https://<host>[:<port>]'),
  },
  {
    name: 'WARIFURI_SCREEN_MAC_DEVICE',
    about: 'Mac の warifuri mac-screen が使うデバイスの名前。画面を開く合図は、このデバイスに送る',
    commands: ['serve'],
  },
  {
    name: 'WARIFURI_SCREEN_MAC_USER',
    about: 'Mac の画面を開ける Tailscale のユーザー(ログイン名)。ほかのユーザーには、ページも画面も出さない',
    commands: ['mac-screen'],
  },
  {
    name: 'WARIFURI_SCREEN_MAC_PHONE',
    about: 'Mac の画面を開ける機器の、Tailscale のアドレス。カンマで区切って並べる。なければ、WARIFURI_SCREEN_MAC_USER のすべての機器から開ける',
    commands: ['mac-screen'],
    check: (v) => (v.split(',').every((a) => net.isIP(a.trim())) ? null : 'must be IP addresses, separated by commas'),
  },
  {
    name: 'WARIFURI_DESK_OWNER_AUTH',
    about: 'デスクの画面(KasmVNC)の、操作できる利用者。user:password の形。本人がデスクを引き継いだときだけ使い、ブラウザには渡さない',
    secret: true,
    commands: ['serve'],
    check: checkCameraAuth,
  },
  {
    name: 'WARIFURI_DESK_VIEWER_AUTH',
    about: 'デスクの画面(KasmVNC)の、見るだけの利用者。user:password の形。ブラウザには渡さない',
    secret: true,
    commands: ['serve'],
    check: checkCameraAuth,
  },
  {
    name: 'WARIFURI_DISCORD_TOKEN',
    section: 'secretary',
    about: '秘書の質問、朝の報告、失敗を Discord に送るボットのトークン。ファイル(_FILE)なら、トークンだけか DISCORD_BOT_TOKEN= の1行を置く。WARIFURI_DISCORD_CHANNEL と一緒に設定すると送る',
    secret: true,
    commands: SECRETARY,
  },
  {
    name: 'WARIFURI_DISCORD_CHANNEL',
    section: 'secretary',
    about: '送る先の Discord のチャンネルの id。本人だけが見るチャンネルにする',
    commands: SECRETARY,
    check: (v) => (/^\d{1,20}$/.test(v) ? null : 'must be a Discord channel id (digits)'),
  },
  {
    name: 'WARIFURI_DISCORD_USER',
    section: 'secretary',
    about: '本人の Discord のユーザーの id。質問と失敗のときにメンションし、Discord で話すときは、この人の書いたことだけを秘書に渡す',
    commands: SECRETARY,
    check: (v) => (/^\d{1,20}$/.test(v) ? null : 'must be a Discord user id (digits)'),
  },
  {
    name: 'WARIFURI_DISCORD_CHAT',
    section: 'secretary',
    about: 'Discord で秘書と話す。on にすると、チャンネルで本人が書いたことを秘書に渡し、秘書の返事と質問のボタンを Discord に返す。画面で書いたことも Discord に写す。同じボットで話すほかの仕組みがあれば、先に止める。WARIFURI_DISCORD_USER が要る',
    def: 'off',
    commands: SECRETARY,
    check: (v) => (v === 'on' || v === 'off' ? null : 'must be on or off'),
  },
  {
    name: 'WARIFURI_GOOGLE_CLIENT_ID',
    about: 'Google カレンダーを warifuri が自分で読むための、ユーザーの Google Cloud の OAuth クライアントの ID。下の2つと一緒に設定すると、カレンダーの変更を AI なしで取り込む',
    commands: GOOGLE,
  },
  {
    name: 'WARIFURI_GOOGLE_ACCOUNT',
    about: 'カレンダーを読む Google アカウントのメールアドレス。設定すると、warifuri google login でほかのアカウントで許可したときに断り、トークンを保存しない',
    commands: ['google'],
  },
  {
    name: 'WARIFURI_GOOGLE_CLIENT_SECRET',
    about: 'その OAuth クライアントのシークレット',
    secret: true,
    commands: GOOGLE,
  },
  {
    name: 'WARIFURI_GOOGLE_REFRESH_TOKEN',
    about: 'Google カレンダーを読む許可のトークン。warifuri google login が書く',
    secret: true,
    commands: GOOGLE,
  },
  {
    name: 'WARIFURI_GOOGLE_CALENDAR_POLL',
    about: 'Google カレンダーに変更がないかを聞く間隔(分)。1 から 60',
    def: '1',
    commands: ['serve'],
    check: (v) => (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 60 ? null : 'must be a number of minutes from 1 to 60'),
  },
  {
    name: 'WARIFURI_GOOGLE_CALENDAR_PUSH',
    about: 'Google カレンダーの変更を、Google からの知らせでも受け取る。on にすると、WARIFURI_PUBLIC_URL の /api/google/calendar/notify に知らせが届き、数秒で取り込む。WARIFURI_PUBLIC_URL が https で、Google から届く必要がある',
    def: 'off',
    commands: ['serve'],
    check: (v) => (v === 'on' || v === 'off' ? null : 'must be on or off'),
  },
  {
    name: 'WARIFURI_GOOGLE_CALENDAR_WRITE',
    about: 'warifuri が置いたタスク、習慣、移動の予定を、本人のメインの Google カレンダーに warifuri が自分で書く。設定の「秘書に任せること」で、カレンダーへの書き出しを任せているときだけ書く。on にしたあと、warifuri google login をやり直す。サーバーの秘書が on のときは秘書が書くので、使わない',
    def: 'off',
    commands: ['serve', 'google'],
    check: (v) => (v === 'on' || v === 'off' ? null : 'must be on or off'),
  },
  {
    name: 'WARIFURI_GOOGLE_CALENDAR_WAKE',
    about: 'Google カレンダーの予定が変わったとき、秘書を起こして見てもらう。off では、変わったことを秘書の会話に書くだけで、秘書は次の回に読む。on にすると、変わるたびに秘書が1回動く。off でも、タスクや習慣の予定に重なる変更があれば、秘書を1回起こして知らせる',
    def: 'off',
    commands: ['serve'],
    check: (v) => (v === 'on' || v === 'off' ? null : 'must be on or off'),
  },
];

const byName = new Map(SETTINGS.map((s) => [s.name, s]));
const fileName = (s) => `${s.name}_FILE`;

// The settings a command reads, as { [flag]: { type: 'string' } } for parseArgs.
export function flagOptions(command) {
  const out = {};
  for (const s of SETTINGS) {
    if (s.flag && (s.name === 'WARIFURI_HOME' || command === 'config' || s.commands.includes(command))) out[s.flag] = { type: 'string' };
  }
  return out;
}

// ~ is the home directory; on Windows ~\ works as well as ~/.
const expandTilde = (p) =>
  p === '~' || p.startsWith('~/') || (path.sep === '\\' && p.startsWith('~\\')) ? path.join(os.homedir(), p.slice(1)) : p;
const clean = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

// The text of a file saved as UTF-8 (with or without a BOM) or as UTF-16, which Windows
// editors and the >> of Windows PowerShell 5.1 may write. Returns { text, encoding }:
// encoding is null for UTF-8, else 'UTF-16LE' or 'UTF-16BE'.
export function decodeText(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: buf.subarray(3).toString('utf8'), encoding: null };
  let encoding = null;
  let start = 0;
  if (buf[0] === 0xff && buf[1] === 0xfe) [encoding, start] = ['UTF-16LE', 2];
  else if (buf[0] === 0xfe && buf[1] === 0xff) [encoding, start] = ['UTF-16BE', 2];
  else if (buf.length >= 4) {
    // No BOM: mostly-ASCII text in UTF-16 has a NUL in every other byte.
    let even = 0;
    let odd = 0;
    for (let i = 0; i < buf.length; i++) if (buf[i] === 0) i % 2 ? odd++ : even++;
    const pairs = buf.length / 2;
    if (odd > pairs / 2 && odd > even) encoding = 'UTF-16LE';
    else if (even > pairs / 2 && even > odd) encoding = 'UTF-16BE';
  }
  if (!encoding) return { text: buf.toString('utf8'), encoding: null };
  const body = Buffer.from(buf.subarray(start, start + ((buf.length - start) & ~1)));
  if (encoding === 'UTF-16BE') body.swap16();
  return { text: body.toString('utf16le').replace(/^﻿/, ''), encoding };
}

// Reads one settings file of the data directory: { values, mode } or null when it is absent.
function readFile(file, problems, warnings) {
  let text;
  try {
    const decoded = decodeText(fs.readFileSync(file));
    text = decoded.text;
    if (decoded.encoding) {
      warnings.push(
        `${file} is saved as ${decoded.encoding}; it was read, but please save it as UTF-8` +
          ` (このファイルは ${decoded.encoding} で保存されています。読み込みましたが、UTF-8 で保存し直してください)`,
      );
    }
  } catch (err) {
    if (err.code !== 'ENOENT') problems.push(`cannot read ${file}: ${err.message}`);
    return null;
  }
  let values;
  try {
    values = parseEnv(text);
  } catch (err) {
    problems.push(`cannot read ${file}: ${err.message}`);
    return null;
  }
  return { values, mode: fs.statSync(file).mode & 0o777 };
}

// Reads <NAME>_FILE: the file's text without one trailing newline.
function readSecretFile(file, problems, label) {
  try {
    return decodeText(fs.readFileSync(file)).text.replace(/\r?\n$/, '');
  } catch (err) {
    problems.push(`${label}: cannot read ${file}: ${err.message}`);
    return undefined;
  }
}

// Loads every setting. flags: parseArgs values (keyed by flag name). env: the real
// environment. command: which command is starting; only the settings it reads are checked
// (`config` checks all). Returns { home, values, entries, warnings, problems }:
// values is { NAME: value } with unset settings left out; entries is one { setting, value,
// source, detail } per setting, for the report; problems stop the command, warnings do not.
export function loadConfig({ flags = {}, env = process.env, command = 'config' } = {}) {
  const problems = [];
  const warnings = [];
  const entries = [];

  const homeFlag = clean(flags.home);
  const homeEnv = clean(env.WARIFURI_HOME);
  const homeSource = homeFlag !== undefined ? 'flag' : homeEnv !== undefined ? 'env' : 'default';
  const home = path.resolve(expandTilde(homeFlag ?? homeEnv ?? byName.get('WARIFURI_HOME').def()));
  entries.push({ setting: byName.get('WARIFURI_HOME'), value: home, source: homeSource });

  const settingsPath = path.join(home, SETTINGS_FILE);
  const secretsPath = path.join(home, SECRETS_FILE);
  const settingsFile = readFile(settingsPath, problems, warnings);
  const secretsFile = readFile(secretsPath, problems, warnings);
  // Later layers lose: secrets.env is read before warifuri.env.
  const layers = [
    { source: 'env', values: env },
    { source: SECRETS_FILE, values: secretsFile?.values ?? {} },
    { source: SETTINGS_FILE, values: settingsFile?.values ?? {} },
  ];

  const known = new Set(SETTINGS.flatMap((s) => (s.secret ? [s.name, fileName(s)] : [s.name])));
  for (const [file, f] of [[SETTINGS_FILE, settingsFile], [SECRETS_FILE, secretsFile]]) {
    if (!f) continue;
    for (const key of Object.keys(f.values)) {
      if (key === 'WARIFURI_HOME') warnings.push(`${file}: WARIFURI_HOME is ignored there; give it as --home or in the environment`);
      else if (!known.has(key)) warnings.push(`${file}: ${key} is not a warifuri setting and is ignored`);
    }
  }
  for (const s of SETTINGS) {
    if (s.secret && clean(settingsFile?.values[s.name]) !== undefined) {
      warnings.push(`${s.name} is written in ${SETTINGS_FILE}; move it to ${SECRETS_FILE}`);
    }
  }
  if (secretsFile && process.platform !== 'win32' && secretsFile.mode & 0o077) {
    warnings.push(`${secretsPath} can be read by others (mode ${secretsFile.mode.toString(8).padStart(3, '0')}); run chmod 600 on it`);
  }

  const values = { WARIFURI_HOME: home };
  for (const s of SETTINGS) {
    if (s.name === 'WARIFURI_HOME') continue;
    let value;
    let source = 'default';
    let detail;
    const flag = s.flag ? clean(flags[s.flag]) : undefined;
    if (flag !== undefined) {
      value = flag;
      source = 'flag';
    } else {
      for (const layer of layers) {
        const direct = clean(layer.values[s.name]);
        const viaFile = s.secret ? clean(layer.values[fileName(s)]) : undefined;
        if (direct !== undefined && viaFile !== undefined) {
          problems.push(`${s.name} and ${fileName(s)} are both set in ${layer.source}; keep one`);
        }
        if (direct !== undefined) {
          value = direct;
          source = layer.source;
        } else if (viaFile !== undefined) {
          const file = path.resolve(layer.source === 'env' ? '.' : home, expandTilde(viaFile));
          value = clean(readSecretFile(file, problems, fileName(s)));
          source = '_FILE';
          detail = `${fileName(s)} in ${layer.source}: ${file}`;
        } else {
          continue;
        }
        // A relative path in a settings file is read from the data directory.
        if (s.path && value !== undefined && layer.source !== 'env') value = path.resolve(home, expandTilde(value));
        break;
      }
    }
    if (value === undefined && s.def !== undefined) value = typeof s.def === 'function' ? s.def(home) : s.def;
    // From the command line or the environment, from the current directory.
    if (value !== undefined && s.path && (source === 'flag' || source === 'env')) value = path.resolve(expandTilde(value));
    if (value !== undefined) values[s.name] = value;
    entries.push({ setting: s, value, source, detail });
    const checked = command === 'config' || s.commands.includes(command);
    const wrong = checked && value !== undefined && s.check ? s.check(value) : null;
    if (wrong) problems.push(`${label(s)} ${wrong}`);
  }
  return { home, values, entries, warnings, problems, files: { settings: settingsPath, secrets: secretsPath } };
}

// How a setting is named to the person: the variable, and the flag when there is one.
export function label(s) {
  return s.flag ? `${s.name} (--${s.flag})` : s.name;
}

// The report of `warifuri config`: one line per setting, secrets masked.
export function describeConfig(cfg) {
  const width = Math.max(...SETTINGS.map((s) => s.name.length));
  const lines = [`settings: ${cfg.files.settings}`, `secrets:  ${cfg.files.secrets}`, ''];
  for (const { setting, value, source, detail } of cfg.entries) {
    const shown = value === undefined ? '(not set)' : setting.secret ? '******** (hidden)' : value;
    const from = value === undefined ? '' : `  [${detail ? `${source}: ${detail}` : source}]`;
    lines.push(`${setting.name.padEnd(width)}  ${shown}${from}`);
  }
  return lines.join('\n');
}

const SECTION_HEADS = {
  client: '# ---- 使う機械の設定。warifuri connect と、タスク確認とカレンダーのフックが読む ----',
  secretary: '# ---- 秘書の定時の仕事。warifuri serve と warifuri secretary が読む ----',
};

// The text of a new warifuri.env: every setting but the data directory and the secrets,
// commented out, with its default.
export function settingsTemplate() {
  const out = [
    '# warifuri の設定。1行に1つ、NAME=値 で書きます。# で始まる行は読みません。',
    '# 環境変数とコマンドの引数は、このファイルより優先します。',
    `# 秘密(${SETTINGS.filter((s) => s.secret).map((s) => s.name).join('、')})は、このファイルではなく ${SECRETS_FILE} に書きます。`,
    '# 項目の説明は docs/configuration.md にあります。',
  ];
  let section;
  for (const s of SETTINGS) {
    if (s.name === 'WARIFURI_HOME' || s.secret) continue;
    if (s.section && s.section !== section) out.push('', SECTION_HEADS[s.section]);
    section = s.section;
    out.push('', `# ${s.about}${s.defText ? `。既定は ${s.defText}` : ''}`);
    out.push(`# ${s.name}=${typeof s.def === 'string' ? s.def : ''}`);
  }
  return `${out.join('\n')}\n`;
}

// The text of a new secrets.env: no values, only the names to fill.
export function secretsTemplate() {
  const out = [
    '# warifuri の秘密。本人だけが読めるようにしておきます(chmod 600)。',
    '# 値をファイルで渡すときは、NAME_FILE=<ファイルの場所> と書きます。',
  ];
  for (const s of SETTINGS) if (s.secret) out.push('', `# ${s.about}`, `# ${s.name}=`);
  return `${out.join('\n')}\n`;
}

// Writes the two templates into the data directory, leaving any file that is already there.
// Returns [{ file, created }].
export function initHome(home) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const out = [];
  for (const [name, text, mode] of [[SETTINGS_FILE, settingsTemplate(), 0o644], [SECRETS_FILE, secretsTemplate(), 0o600]]) {
    const file = path.join(home, name);
    try {
      fs.writeFileSync(file, text, { flag: 'wx', mode });
      fs.chmodSync(file, mode);
      out.push({ file, created: true });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      out.push({ file, created: false });
    }
  }
  return out;
}

// The table in docs/configuration.md.
export function settingsTable() {
  const cell = (v) => String(v).replace(/\|/g, '\\|');
  const rows = [
    '| 名前 | 内容 | 既定 | 引数 | 秘密 | 使うコマンド |',
    '|---|---|---|---|---|---|',
  ];
  for (const s of SETTINGS) {
    const def = s.defText ?? (typeof s.def === 'string' ? s.def : '');
    rows.push(
      `| \`${s.name}\` | ${cell(s.about)} | ${def ? `\`${def}\`` : 'なし'} | ${s.flag ? `\`--${s.flag}\`` : ''} | ${s.secret ? '秘密' : ''} | ${s.commands.join('、')} |`,
    );
  }
  return rows.join('\n');
}
