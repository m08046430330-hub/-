/**
 * 会計写真 → LINE用文章 変換ボット（Google Apps Script）
 *
 * LINE公式アカウントに「会計表示（伝票一覧）」画面の写真を送ると、
 * 店用の報告（全伝票）と、女性ごとの報告（係1ごと）に分けて返信します。
 *
 * スクリプト プロパティに次の2つを設定してください（設定手順は README を参照）:
 *   LINE_CHANNEL_ACCESS_TOKEN  … LINE Developers のチャネルアクセストークン（長期）
 *   GEMINI_API_KEY             … Google AI Studio の APIキー
 */

// ===== 設定 =====
// 混雑で失敗したときは次のモデルを順に試します
const GEMINI_MODELS = ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.1-flash-lite'];
const STORE_STAFF = ['店', ''];  // 係がこの値の伝票は女性別の報告を作らず、店用の報告にだけ載せます
const SEND_STAFF_REPORTS = true; // false にすると店用の報告だけ返します

// ===== LINE から呼ばれる入口 =====
function doPost(e) {
  const body = JSON.parse(e.postData.contents);
  (body.events || []).forEach(function (ev) {
    try {
      handleEvent(ev);
    } catch (err) {
      console.error(err);
      safeReply(ev, ['読み取りに失敗しました。もう一度写真を送ってください。\n（' + String(err.message || err).slice(0, 100) + '）']);
    }
  });
  return ContentService.createTextOutput('OK');
}

function handleEvent(ev) {
  if (ev.type !== 'message') return;
  if (ev.message.type === 'image') {
    const image = getLineImage(ev.message.id);
    const data = readSlipsWithGemini(image);
    safeReply(ev, buildMessages(data));
  } else if (ev.message.type === 'text') {
    safeReply(ev, ['会計表示画面の写真を送ってください。\n店用の報告と、女性ごとの報告に分けて返信します。']);
  }
}

// ===== LINE =====
function prop(name) {
  const v = PropertiesService.getScriptProperties().getProperty(name);
  if (!v) throw new Error('スクリプト プロパティ ' + name + ' が未設定です');
  return v;
}

function getLineImage(messageId) {
  const res = UrlFetchApp.fetch('https://api-data.line.me/v2/bot/message/' + messageId + '/content', {
    headers: { Authorization: 'Bearer ' + prop('LINE_CHANNEL_ACCESS_TOKEN') },
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) throw new Error('画像の取得に失敗 (' + res.getResponseCode() + ')');
  return res.getBlob();
}

function lineApi(path, payload) {
  return UrlFetchApp.fetch('https://api.line.me/v2/bot/message/' + path, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + prop('LINE_CHANNEL_ACCESS_TOKEN') },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  }).getResponseCode();
}

// texts の1つ1つを別々の吹き出しで送ります（LINE の決まりで1回5つまで。6つ目以降は続けて送ります）
function safeReply(ev, texts) {
  const messages = texts.map(function (t) { return { type: 'text', text: String(t).slice(0, 5000) }; });
  const chunks = [];
  for (let i = 0; i < messages.length; i += 5) chunks.push(messages.slice(i, i + 5));
  const userId = ev.source && ev.source.userId;
  chunks.forEach(function (chunk, i) {
    const ok = i === 0 && lineApi('reply', { replyToken: ev.replyToken, messages: chunk }) === 200;
    // 2回目以降、または返信期限切れのときはプッシュで送る
    if (!ok && userId) lineApi('push', { to: userId, messages: chunk });
  });
}

// ===== Gemini で写真を読み取る =====
const PROMPT = [
  'これはクラブの会計ソフト「会計表示（伝票一覧）」画面の写真です。',
  '表の各行（伝票）から次の項目を読み取り、JSONだけを返してください。',
  '- slip: 伝票No.（数値）',
  '- name: 会員名（お客様名）',
  '- staff: 係1',
  '- shokei: 「小計1」列の金額（数値、カンマなし）',
  '- daikei: 「お会計金額（立替含む）」列の金額（数値、カンマなし）',
  '- date: 伝票日付（例 "26/11/30"）',
  '画面下部の合計行から total_shokei（小計1の合計）と total_daikei（お会計金額の合計）も読み取ってください。読めない場合は null。',
  '形式: {"rows":[...],"total_shokei":数値,"total_daikei":数値}',
].join('\n');

function readSlipsWithGemini(blob) {
  const payload = {
    contents: [{ parts: [
      { text: PROMPT },
      { inline_data: { mime_type: blob.getContentType() || 'image/jpeg', data: Utilities.base64Encode(blob.getBytes()) } },
    ] }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0 },
  };
  let lastError = '';
  for (let round = 0; round < 2; round++) {
    for (const model of GEMINI_MODELS) {
      const res = UrlFetchApp.fetch(
        'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent',
        {
          method: 'post',
          contentType: 'application/json',
          headers: { 'x-goog-api-key': prop('GEMINI_API_KEY') },
          payload: JSON.stringify(payload),
          muteHttpExceptions: true,
        });
      const code = res.getResponseCode();
      if (code === 200) {
        const parts = JSON.parse(res.getContentText()).candidates[0].content.parts;
        return JSON.parse(parts[parts.length - 1].text);
      }
      lastError = model + ': ' + code;
      if (code !== 503 && code !== 429 && code !== 404 && code !== 500) break; // キー不正などは即終了
    }
    Utilities.sleep(2000);
  }
  throw new Error('Gemini が混雑中です (' + lastError + ')');
}

// ===== 文章を組み立てる =====
function yen(n) {
  return '¥' + Number(n || 0).toLocaleString('ja-JP');
}

function sum(rows, key) {
  return rows.reduce(function (s, r) { return s + Number(r[key] || 0); }, 0);
}

function slipLines(r, withStaff) {
  return [
    r.name + ' 様' + (withStaff && r.staff ? '（係: ' + r.staff + '）' : ''),
    '大計 ' + yen(r.daikei),
    '小計 ' + yen(r.shokei),
    '',
  ];
}

// 返り値: [店用の報告, 女性Aの報告, 女性Bの報告, ...]
function buildMessages(data) {
  const rows = (data.rows || []).map(function (r) {
    r.staff = String(r.staff || '').trim();
    return r;
  });
  if (rows.length === 0) return ['伝票が読み取れませんでした。画面全体が写るように撮り直してください。'];

  const date = String(rows[0].date || '').replace(/^\d{2}\//, ''); // "26/11/30" → "11/30"
  const day = date ? date + ' ' : '';

  // --- 店用（全伝票） ---
  const store = ['【' + day + '店 会計報告】', ''];
  rows.forEach(function (r) { store.push.apply(store, slipLines(r, true)); });
  const sumDaikei = sum(rows, 'daikei');
  const sumShokei = sum(rows, 'shokei');
  store.push('合計（' + rows.length + '件）', '大計 ' + yen(sumDaikei), '小計 ' + yen(sumShokei));

  // 画面の合計行と照合して、読み違いがあれば知らせる
  const warn = [];
  if (data.total_daikei != null && Number(data.total_daikei) !== sumDaikei) {
    warn.push('大計の合計が画面（' + yen(data.total_daikei) + '）と一致しません');
  }
  if (data.total_shokei != null && Number(data.total_shokei) !== sumShokei) {
    warn.push('小計の合計が画面（' + yen(data.total_shokei) + '）と一致しません');
  }
  if (warn.length) store.push('', '⚠ ' + warn.join('\n⚠ '), '数字を確認してください。');

  const messages = [store.join('\n').trim()];
  if (!SEND_STAFF_REPORTS) return messages;

  // --- 女性ごと（係1でまとめる。店の伝票は除く） ---
  const order = [];
  const groups = {};
  rows.forEach(function (r) {
    if (STORE_STAFF.indexOf(r.staff) >= 0) return;
    if (!groups[r.staff]) { groups[r.staff] = []; order.push(r.staff); }
    groups[r.staff].push(r);
  });
  order.forEach(function (staff) {
    const g = groups[staff];
    const lines = ['【' + day + staff + 'さん 成績報告】', ''];
    g.forEach(function (r) { lines.push.apply(lines, slipLines(r, false)); });
    if (g.length > 1) {
      lines.push('合計（' + g.length + '件）', '大計 ' + yen(sum(g, 'daikei')), '小計 ' + yen(sum(g, 'shokei')));
    }
    if (g.length > 1) lines.push('');
    lines.push('お疲れさまでした。');
    messages.push(lines.join('\n').trim());
  });
  return messages;
}

// ===== 動作確認用（エディタから実行できます） =====
function testBuildMessages() {
  buildMessages({
    rows: [
      { slip: 827, name: '國府喜久夫', staff: 'ゆうな', shokei: 81000, daikei: 234520, date: '26/11/30' },
      { slip: 829, name: '奥村', staff: '店', shokei: 59000, daikei: 84370, date: '26/11/30' },
      { slip: 831, name: 'かず', staff: 'ゆみか', shokei: 85000, daikei: 195910, date: '26/11/30' },
    ],
    total_shokei: 225000, total_daikei: 514800,
  }).forEach(function (m) { console.log(m); });
}
