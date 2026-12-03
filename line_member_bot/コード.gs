/**
 * MEMBER LIST 読み取りボット(LINE × Gemini / Google Apps Script)
 *
 * 女性成績報告グループにボットを入れておき、MEMBER LIST の写真を送ると、
 * 氏名・係・口座・同伴・誘客・金額(小計/大計・値引き後)・備考 を読み取って同じグループに返信します。
 * ボットとの1対1トークに写真を送った場合は、登録したグループへ結果を送ります。
 *
 * スクリプト プロパティ(プロジェクトの設定 → スクリプト プロパティ)に登録するもの:
 *   LINE_TOKEN(または LINE_CHANNEL_ACCESS_TOKEN) … LINE のチャネルアクセストークン(長期)
 *   GEMINI_API_KEY  … Google AI Studio の API キー
 *   TARGET_GROUP_ID … (自動登録)グループで「このグループに送信」と送ると入ります
 */

// 上から順に試し、混雑などで失敗したら次のモデルを使います。
var GEMINI_MODELS = ['gemini-3-flash-preview', 'gemini-3.5-flash', 'gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-3.1-flash-lite'];

// Apps Script は1回6分で強制終了されるため、読み取りに使う時間の上限(ミリ秒)
var TIME_LIMIT_MS = 4 * 60 * 1000;

// 係・口座欄に書かれる名前の候補(読み間違いを減らすため)。女性が増えたらここに追加してください。
// スクリプト プロパティ STAFF_NAMES に「ゆうな,あきら,…」と登録すると、そちらが優先されます。
var STAFF_NAMES = ['ゆうな', 'あきら', 'あんり', 'ゆみか', 'はるか', 'ありす', '店'];

var PROMPT = [
  'この写真は飲食店の手書き「MEMBER LIST」(来店客の記録表)です。',
  '様式は2種類あります。',
  '  新様式: 列が「小計/大計」「備考/値引き後」',
  '  旧様式: 列が「金額」「備考」',
  '記入されている行だけを上から順に読み取り、次のJSONだけを返してください。',
  '',
  '{',
  '  "is_member_list": MEMBER LIST の写真なら true、それ以外の写真なら false,',
  '  "date": "表の右上の日付(例: 11/30(月))。読めなければ空文字",',
  '  "date_iso": "同じ日付を YYYY-MM-DD 形式で(年が書かれていなければ空文字でよい)",',
  '  "rows": [',
  '    {',
  '      "name": "氏名欄(「様」は付けない)",',
  '      "staff": "係・口座欄",',
  '      "douhan": "同伴欄。○なら「○」、空欄なら空文字",',
  '      "yuukyaku": "誘客欄。空欄なら空文字",',
  '      "subtotal": 「小計/大計」欄に金額が2つ書かれている場合の小計(整数)。1つだけならnull,',
  '      "amount": 「小計/大計」欄の大計(金額が1つだけならその金額)、旧様式なら「金額」欄。円の整数でカンマや¥は除く。空欄ならnull,',
  '      "discounted": 「備考/値引き後」欄に書かれた値引き後の金額(整数)。無ければnull,',
  '      "note": "備考欄の文字(値引き後の金額は除く)。空欄なら空文字"',
  '    }',
  '  ]',
  '}',
  '',
  '注意:',
  '- 氏名が空欄の行は含めない。',
  '- 印刷された薄い文字や透けて見える裏の文字は無視する。',
  '- 表の上に赤ペンなどで大きく書かれた数字(日計・累計など、複数の行や列にまたがる文字)は無視し、どの行の値にも入れない。',
  '- 読みにくい文字は最も可能性の高い読みを入れる。',
  '- 氏名は姓と名の間だけ半角スペース1つにし、1語の名前(例: かず)の文字間に空白を入れない。'
].join('\n');

function doPost(e) {
  var body = JSON.parse(e.postData.contents);
  (body.events || []).forEach(function (ev) {
    try {
      logRow('受信', ev.type + ' / ' + (ev.message ? ev.message.type : '-') + ' / ' + (ev.source ? ev.source.type : '-'));
      handleEvent(ev);
    } catch (err) {
      console.error(err && err.stack || err);
      logRow('エラー', err && err.stack || err);
      var busy = String(err && err.message || err).indexOf('GEMINI_BUSY') === 0;
      try {
        send(ev, busy ? '⚠ 読み取りAIが混雑していて読み取れませんでした。数分おいてから写真を送り直してください。'
                      : '⚠ 読み取り中にエラーが起きました。もう一度写真を送ってください。');
      } catch (_) {}
    }
  });
  return ContentService.createTextOutput('OK');
}

function handleEvent(ev) {
  if (ev.type !== 'message') return;

  // LINE が同じイベントを再送しても二重に処理しない
  var cache = CacheService.getScriptCache();
  if (ev.webhookEventId) {
    if (cache.get(ev.webhookEventId)) return;
    cache.put(ev.webhookEventId, '1', 600);
  }

  var src = ev.source || {};
  var inGroup = src.type === 'group' || src.type === 'room';

  if (ev.message.type === 'text') {
    var t = ev.message.text.trim();
    if (inGroup && t === 'このグループに送信') {
      prop().setProperty('TARGET_GROUP_ID', src.groupId || src.roomId);
      reply(ev.replyToken, '✅ 1対1トークに送られた写真の結果も、このグループに送るよう設定しました。');
    } else if (!inGroup && t === '使い方') {
      reply(ev.replyToken, 'MEMBER LIST の写真を送ると、氏名・係・同伴・誘客・金額・備考を読み取ります。');
    }
    return;
  }

  if (ev.message.type !== 'image') return;

  var image = fetchLineImage(ev.message.id);
  var data = readMemberList(image);

  if (!data.is_member_list || !data.rows || data.rows.length === 0) {
    logRow('対象外', JSON.stringify(data));
    // グループでは関係ない写真に反応しない
    if (!inGroup) reply(ev.replyToken, 'MEMBER LIST を読み取れませんでした。表全体が写るように撮り直してください。');
    return;
  }

  logRow('読み取り', JSON.stringify(data));
  var day = businessDate(data);
  saveRecords(day, data.rows);

  // 1通目: 全体の報告、2通目以降: 女性ごとのLINE文(そのまま転送できる形)
  // 女性向けの文は1人1通。吹き出しを長押し→コピーで、手直しせずそのまま女性に送れる形にする。
  var staffMsgs = formatStaffMessages(day, data.rows);
  var guide = ['📋 女性への報告(' + (staffMsgs.length ? '2通目から。長押し→コピーでそのまま送れます' : '該当なし') + ')'];
  staffMsgs.forEach(function (m, i) { guide.push((i + 2) + '通目 → ' + m.staff); });
  var texts = [guide.join('\n') + '\n\n' + formatReport(data)]
    .concat(staffMsgs.map(function (m) { return m.text; }));
  var target = prop().getProperty('TARGET_GROUP_ID');

  if (!inGroup && target) {
    pushMany(target, texts);
    reply(ev.replyToken, '✅ 女性成績報告に送信しました。');
  } else {
    sendMany(ev, texts);
  }
}

// ---------- 整形 ----------

function formatReport(data) {
  var out = ['【CLUB 四十五】' + (data.date || ''), ''];
  var all = newSum();
  var byStaff = {};   // 女性(係)ごとの合計
  var order = [];

  data.rows.forEach(function (r) {
    var dai = toInt(r.amount);      // 大計(旧様式は「金額」)
    var sho = toInt(r.subtotal);    // 小計
    var disc = toInt(r.discounted); // 値引き後
    var staff = r.staff || '(係なし)';
    if (!byStaff[staff]) { byStaff[staff] = newSum(); order.push(staff); }
    addSum(all, dai, sho, disc);
    addSum(byStaff[staff], dai, sho, disc);

    out.push((r.name || '') + ' 様 (係: ' + (r.staff || '－') + ')');
    var extra = [];
    if (r.douhan) extra.push('同伴: ' + r.douhan);
    if (r.yuukyaku) extra.push('誘客: ' + r.yuukyaku);
    if (extra.length) out.push(extra.join(' / '));
    out.push('大計 ' + (dai === null ? '－' : yen(dai)));
    if (sho !== null) out.push('小計 ' + yen(sho));
    if (disc !== null) out.push('値引き後 ' + yen(disc));
    if (r.note) out.push('備考: ' + r.note);
    out.push('');
  });

  out.push('━━ 女性別合計 ━━');
  order.forEach(function (staff) {
    out.push(staff + ' (' + byStaff[staff].count + '件)');
    pushSum(out, byStaff[staff]);
    out.push('');
  });

  out.push('━━ 総合計 (' + all.count + '件) ━━');
  pushSum(out, all);
  return out.join('\n');
}

function newSum() {
  return { count: 0, dai: 0, sho: 0, disc: 0, hasSho: false, hasDisc: false };
}

function addSum(t, dai, sho, disc) {
  t.count++;
  if (dai !== null) t.dai += dai;
  if (sho !== null) { t.sho += sho; t.hasSho = true; }
  if (disc !== null) t.hasDisc = true;
  t.disc += disc !== null ? disc : (dai || 0);
}

function pushSum(out, t) {
  out.push('大計 ' + yen(t.dai));
  if (t.hasSho) out.push('小計 ' + yen(t.sho));
  if (t.hasDisc) out.push('値引き後 ' + yen(t.disc));
}

// ---------- 女性ごとのLINE文と月の合計 ----------

// 女性ごとの文面を作る。月の合計は「売上記録」シートから計算する。
function formatStaffMessages(day, rows) {
  var md = Number(day.slice(5, 7)) + '/' + Number(day.slice(8, 10));
  var month = Number(day.slice(5, 7));
  var monthSum = monthlyTotals(day);
  var order = [], byStaff = {};
  rows.forEach(function (r) {
    var staff = (r.staff || '').trim();
    if (!staff || staff === '店') return;
    if (!byStaff[staff]) { byStaff[staff] = []; order.push(staff); }
    byStaff[staff].push(r);
  });

  return order.map(function (staff) {
    var out = [md, ''];
    byStaff[staff].forEach(function (r) {
      var dai = toInt(r.amount), sho = toInt(r.subtotal), disc = toInt(r.discounted);
      out.push('・' + String(r.name || '').replace(/\s+/g, '') + '様');
      out.push('大計  ' + (dai === null ? '－' : yen(dai)));
      if (sho !== null) out.push('小計  ' + yen(sho));
      if (disc !== null) out.push('値引き後  ' + yen(disc));
      out.push('');
    });
    var m = monthSum[staff] || { sho: 0, sales: 0 };
    out.push('');
    out.push(month + '月');
    out.push('小計     ' + yen(m.sho));
    out.push('総売上  ' + yen(m.sales));
    return { staff: staff, text: out.join('\n') };
  });
}

// 営業日(YYYY-MM-DD)。表の日付が読めなければ、朝6時までは前日扱いの今日。
function businessDate(data) {
  var now = new Date();
  var today = Utilities.formatDate(new Date(now.getTime() - 6 * 3600 * 1000), 'Asia/Tokyo', 'yyyy-MM-dd');
  var iso = String(data.date_iso || '');
  var m = iso.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  var y, mo, d;
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else {
    var t = String(data.date || '');
    var a = t.match(/(\d{4})\s*年/);
    var b = t.match(/(\d{1,2})\s*[月\/]\s*(\d{1,2})/);
    if (!b) return today;
    mo = +b[1]; d = +b[2];
    y = a ? +a[1] : +today.slice(0, 4);
    if (!a && mo > +today.slice(5, 7) + 1) y -= 1;   // 1月に12月の表を送った場合など
  }
  return y + '-' + ('0' + mo).slice(-2) + '-' + ('0' + d).slice(-2);
}

var RECORD_HEADER = ['日付', '氏名', '係', '小計', '大計', '値引き後', '同伴', '誘客', '備考', '登録日時'];

function recordSheet() {
  var ss = logSpreadsheet();
  var sh = ss.getSheetByName('売上記録');
  if (!sh) {
    sh = ss.insertSheet('売上記録', ss.getSheets().length);
    sh.appendRow(RECORD_HEADER);
  }
  return sh;
}

function cellDate(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Tokyo', 'yyyy-MM-dd');
  return String(v).replace(/^'/, '');
}

// 同じ日付の記録は置き換える(写真を送り直しても二重に数えない)
function saveRecords(day, rows) {
  var sh = recordSheet();
  var values = sh.getDataRange().getValues();
  var keep = values.slice(1).filter(function (r) { return cellDate(r[0]) !== day; });
  var stamp = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm');
  rows.forEach(function (r) {
    keep.push(["'" + day, r.name || '', (r.staff || '').trim(), toInt(r.subtotal), toInt(r.amount),
      toInt(r.discounted), r.douhan || '', r.yuukyaku || '', r.note || '', stamp]);
  });
  keep.sort(function (x, y) { return cellDate(x[0]) < cellDate(y[0]) ? -1 : cellDate(x[0]) > cellDate(y[0]) ? 1 : 0; });
  sh.clearContents();
  sh.getRange(1, 1, 1, RECORD_HEADER.length).setValues([RECORD_HEADER]);
  if (keep.length) sh.getRange(2, 1, keep.length, RECORD_HEADER.length).setValues(keep);
}

// その月の1日〜day までの、女性ごとの 小計 と 総売上(値引き後があればそれ、なければ大計)
function monthlyTotals(day) {
  var ym = day.slice(0, 7);
  var res = {};
  recordSheet().getDataRange().getValues().slice(1).forEach(function (r) {
    var d = cellDate(r[0]);
    if (d.slice(0, 7) !== ym || d > day) return;
    var staff = String(r[2] || '');
    if (!res[staff]) res[staff] = { sho: 0, sales: 0 };
    var sho = toInt(r[3]), dai = toInt(r[4]), disc = toInt(r[5]);
    res[staff].sho += sho || 0;
    res[staff].sales += disc !== null ? disc : (dai || 0);
  });
  return res;
}

// ログに残っている過去の読み取り結果から「売上記録」を作り直す(最初に1回エディタで実行)
function ログから売上記録を作る() {
  var sh = logSpreadsheet().getSheets()[0];
  var n = 0;
  sh.getDataRange().getValues().forEach(function (r) {
    if (r[1] !== '読み取り') return;
    try {
      var data = JSON.parse(r[2]);
      if (Array.isArray(data)) data = data[0];
      if (!data || !data.rows || !data.rows.length) return;
      saveRecords(businessDate(data), data.rows);
      n++;
    } catch (e) { console.warn(e); }
  });
  console.log(n + '件の読み取り結果を売上記録に入れました。');
}

function toInt(v) {
  if (v === null || v === undefined || v === '') return null;
  var n = parseInt(String(v).replace(/[^\d-]/g, ''), 10);
  return isNaN(n) ? null : n;
}

function yen(n) {
  return '¥' + String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// ---------- Gemini ----------

function readMemberList(blob) {
  var key = prop().getProperty('GEMINI_API_KEY');
  var names = prop().getProperty('STAFF_NAMES');
  names = names ? names.split(/[,、\s]+/).filter(String) : STAFF_NAMES;
  var prompt = PROMPT + '\n- 係・口座欄と誘客欄の名前は、次の候補のどれかであることが多い。字形が近ければ候補の表記に合わせる(候補に無い名前ならそのまま書く): '
    + names.join('、');
  var payload = {
    contents: [{ parts: [
      { text: prompt },
      { inline_data: { mime_type: blob.getContentType() || 'image/jpeg', data: Utilities.base64Encode(blob.getBytes()) } }
    ] }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0, thinkingConfig: { thinkingLevel: 'low' } }
  };

  var lastErr = '';
  var start = Date.now();
  for (var attempt = 0; attempt < 3; attempt++) {
    for (var i = 0; i < GEMINI_MODELS.length; i++) {
      if (Date.now() - start > TIME_LIMIT_MS) break;
      var t0 = Date.now();
      var res;
      try {
        res = UrlFetchApp.fetch(
          'https://generativelanguage.googleapis.com/v1beta/models/' + GEMINI_MODELS[i] + ':generateContent',
          { method: 'post', contentType: 'application/json', headers: { 'x-goog-api-key': key },
            payload: JSON.stringify(payload), muteHttpExceptions: true });
      } catch (e) {
        lastErr = GEMINI_MODELS[i] + ': ' + e;
        logRow('Gemini失敗', lastErr);
        continue;
      }
      if (res.getResponseCode() === 200) {
        var parts = JSON.parse(res.getContentText()).candidates[0].content.parts;
        var txt = parts[parts.length - 1].text.replace(/^```(json)?|```$/g, '').trim();
        var data = JSON.parse(txt);
        if (Array.isArray(data)) data = data[0] || {};   // まれに [ {...} ] の形で返るため
        data._model = GEMINI_MODELS[i] + ' ' + Math.round((Date.now() - t0) / 1000) + '秒';
        return data;
      }
      lastErr = GEMINI_MODELS[i] + ': ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 150);
      logRow('Gemini失敗', lastErr + ' (' + Math.round((Date.now() - t0) / 1000) + '秒)');
    }
    if (Date.now() - start > TIME_LIMIT_MS) break;
    Utilities.sleep(5000);
  }
  throw new Error('GEMINI_BUSY ' + lastErr);
}

// ---------- LINE ----------

function fetchLineImage(messageId) {
  var res = UrlFetchApp.fetch('https://api-data.line.me/v2/bot/message/' + messageId + '/content', {
    headers: { Authorization: 'Bearer ' + lineToken() }, muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) {
    throw new Error('LINE から写真を取得できません: ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 200));
  }
  return res.getBlob();
}

// 返信(無料)を試し、時間切れなどで失敗したらプッシュで送る
function send(ev, text) {
  if (reply(ev.replyToken, text)) return;
  var s = ev.source || {};
  push(s.groupId || s.roomId || s.userId, text);
}

// 複数の文をまとめて送る。返信は1回5通まで、残りはプッシュで送る。
function sendMany(ev, texts) {
  var s = ev.source || {};
  var to = s.groupId || s.roomId || s.userId;
  var first = texts.slice(0, 5), rest = texts.slice(5);
  var res = lineApi('reply', { replyToken: ev.replyToken, messages: toMessages(first) });
  if (res.getResponseCode() !== 200) {
    logRow('返信失敗', res.getResponseCode() + ' ' + res.getContentText().slice(0, 300));
    rest = texts;
  }
  if (rest.length) pushMany(to, rest);
}

function pushMany(to, texts) {
  for (var i = 0; i < texts.length; i += 5) {
    var res = lineApi('push', { to: to, messages: toMessages(texts.slice(i, i + 5)) });
    if (res.getResponseCode() !== 200) throw new Error('LINE push 失敗: ' + res.getContentText());
  }
}

function toMessages(texts) {
  return texts.map(function (t) { return { type: 'text', text: t.slice(0, 5000) }; });
}

function reply(replyToken, text) {
  var res = lineApi('reply', { replyToken: replyToken, messages: [{ type: 'text', text: text }] });
  if (res.getResponseCode() !== 200) logRow('返信失敗', res.getResponseCode() + ' ' + res.getContentText().slice(0, 300));
  return res.getResponseCode() === 200;
}

function push(to, text) {
  var res = lineApi('push', { to: to, messages: [{ type: 'text', text: text }] });
  if (res.getResponseCode() !== 200) throw new Error('LINE push 失敗: ' + res.getContentText());
}

function lineApi(kind, payload) {
  return UrlFetchApp.fetch('https://api.line.me/v2/bot/message/' + kind, {
    method: 'post', contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + lineToken() },
    payload: JSON.stringify(payload), muteHttpExceptions: true
  });
}

// LINE のトークン。LINE_TOKEN が無ければ LINE_CHANNEL_ACCESS_TOKEN を使います。
function lineToken() {
  var p = prop();
  return p.getProperty('LINE_TOKEN') || p.getProperty('LINE_CHANNEL_ACCESS_TOKEN');
}

function prop() {
  return PropertiesService.getScriptProperties();
}

// ---------- 記録・動作確認用 ----------

// 処理の記録をスプレッドシート「女性成績報告LINE_ログ」に残します(初回に自動作成)。
function logSpreadsheet() {
  var p = prop();
  var id = p.getProperty('LOG_SHEET_ID');
  var ss = id ? SpreadsheetApp.openById(id) : null;
  if (!ss) {
    ss = SpreadsheetApp.create('女性成績報告LINE_ログ');
    p.setProperty('LOG_SHEET_ID', ss.getId());
  }
  return ss;
}

function logRow(kind, msg) {
  try {
    logSpreadsheet().getSheets()[0].appendRow([new Date(), kind, String(msg).slice(0, 4000)]);
  } catch (e) {
    console.error('ログ書き込み失敗: ' + e);
  }
}

// エディタで「診断」を選んで実行してください。設定とLINE・Geminiへの接続を確認します。
function 診断() {
  var p = prop();
  var out = [];
  out.push('登録されているプロパティ名: ' + Object.keys(p.getProperties()).join(', '));
  out.push('LINEトークン: ' + (lineToken() ? '設定済み' : '★未設定'));
  out.push('GEMINI_API_KEY: ' + (p.getProperty('GEMINI_API_KEY') ? '設定済み' : '★未設定'));

  var line = UrlFetchApp.fetch('https://api.line.me/v2/bot/info', {
    headers: { Authorization: 'Bearer ' + lineToken() }, muteHttpExceptions: true });
  out.push('LINE接続: ' + line.getResponseCode() + ' ' + line.getContentText().slice(0, 150));

  GEMINI_MODELS.forEach(function (m) {
    var r = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + m + ':generateContent', {
      method: 'post', contentType: 'application/json', headers: { 'x-goog-api-key': p.getProperty('GEMINI_API_KEY') },
      payload: JSON.stringify({ contents: [{ parts: [{ text: 'OKとだけ返して' }] }] }), muteHttpExceptions: true });
    out.push('Gemini ' + m + ': ' + r.getResponseCode() + (r.getResponseCode() === 200 ? '' : ' ' + r.getContentText().slice(0, 150)));
  });

  var msg = out.join('\n');
  console.log(msg);
  logRow('診断', msg);
}
