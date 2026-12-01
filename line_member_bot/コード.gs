/**
 * MEMBER LIST 読み取りボット(LINE × Gemini / Google Apps Script)
 *
 * 女性成績報告グループにボットを入れておき、MEMBER LIST の写真を送ると、
 * 氏名・係・口座・同伴・誘客・金額・備考 を読み取って同じグループに返信します。
 * ボットとの1対1トークに写真を送った場合は、登録したグループへ結果を送ります。
 *
 * スクリプト プロパティ(プロジェクトの設定 → スクリプト プロパティ)に登録するもの:
 *   LINE_TOKEN      … LINE のチャネルアクセストークン(長期)
 *   GEMINI_API_KEY  … Google AI Studio の API キー
 *   TARGET_GROUP_ID … (自動登録)グループで「このグループに送信」と送ると入ります
 */

// 上から順に試し、混雑などで失敗したら次のモデルを使います。
var GEMINI_MODELS = ['gemini-3-flash-preview', 'gemini-flash-latest', 'gemini-3.5-flash'];

var PROMPT = [
  'この写真は飲食店の手書き「MEMBER LIST」(来店客の記録表)です。',
  '記入されている行だけを上から順に読み取り、次のJSONだけを返してください。',
  '',
  '{',
  '  "is_member_list": MEMBER LIST の写真なら true、それ以外の写真なら false,',
  '  "date": "表の右上の日付(例: 11/30(月))。読めなければ空文字",',
  '  "rows": [',
  '    {',
  '      "name": "氏名欄(「様」は付けない)",',
  '      "staff": "係・口座欄",',
  '      "douhan": "同伴欄。○なら「○」、空欄なら空文字",',
  '      "yuukyaku": "誘客欄。空欄なら空文字",',
  '      "amount": 金額欄の数字(円、整数。カンマや¥は除く。空欄ならnull),',
  '      "note": "備考欄。空欄なら空文字"',
  '    }',
  '  ],',
  '  "handwritten_total": 赤字などで手書きされた日計の数字(整数。無ければnull)',
  '}',
  '',
  '注意:',
  '- 氏名が空欄の行は含めない。',
  '- 印刷された薄い文字や透けて見える裏の文字は無視する。',
  '- 読みにくい文字は最も可能性の高い読みを入れる。'
].join('\n');

function doPost(e) {
  var body = JSON.parse(e.postData.contents);
  (body.events || []).forEach(function (ev) {
    try {
      handleEvent(ev);
    } catch (err) {
      console.error(err && err.stack || err);
      try { send(ev, '⚠ 読み取り中にエラーが起きました。もう一度写真を送ってください。'); } catch (_) {}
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
    // グループでは関係ない写真に反応しない
    if (!inGroup) reply(ev.replyToken, 'MEMBER LIST を読み取れませんでした。表全体が写るように撮り直してください。');
    return;
  }

  var text = formatReport(data);
  var target = prop().getProperty('TARGET_GROUP_ID');

  if (!inGroup && target) {
    push(target, text);
    reply(ev.replyToken, '✅ 女性成績報告に送信しました。\n\n' + text);
  } else {
    send(ev, text);
  }
}

// ---------- 整形 ----------

function formatReport(data) {
  var CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
  var dash = '－';
  var line = '━━━━━━━━━━';
  var out = ['【CLUB 四十五】' + (data.date || ''), line];
  var total = 0;

  data.rows.forEach(function (r, i) {
    var amt = toInt(r.amount);
    if (amt !== null) total += amt;
    if (i > 0) out.push('');
    out.push((CIRCLED.charAt(i) || (i + 1) + '.') + (r.name || '') + ' 様');
    out.push('係：' + (r.staff || dash));
    out.push('同伴：' + (r.douhan || dash));
    out.push('誘客：' + (r.yuukyaku || dash));
    out.push('金額：' + (amt === null ? dash : yen(amt)));
    out.push('備考：' + (r.note || dash));
  });

  out.push(line);
  out.push('合計：' + yen(total));

  var hw = toInt(data.handwritten_total);
  if (hw !== null && hw !== total) {
    out.push('⚠ 手書きの合計(' + yen(hw) + ')と一致しません。金額を確認してください。');
  }
  return out.join('\n');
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
  var payload = {
    contents: [{ parts: [
      { text: PROMPT },
      { inline_data: { mime_type: blob.getContentType() || 'image/jpeg', data: Utilities.base64Encode(blob.getBytes()) } }
    ] }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0, thinkingConfig: { thinkingLevel: 'low' } }
  };

  var lastErr = '';
  for (var attempt = 0; attempt < 2; attempt++) {
    for (var i = 0; i < GEMINI_MODELS.length; i++) {
      var res = UrlFetchApp.fetch(
        'https://generativelanguage.googleapis.com/v1beta/models/' + GEMINI_MODELS[i] + ':generateContent',
        { method: 'post', contentType: 'application/json', headers: { 'x-goog-api-key': key },
          payload: JSON.stringify(payload), muteHttpExceptions: true });
      if (res.getResponseCode() === 200) {
        var parts = JSON.parse(res.getContentText()).candidates[0].content.parts;
        var txt = parts[parts.length - 1].text.replace(/^```(json)?|```$/g, '').trim();
        return JSON.parse(txt);
      }
      lastErr = GEMINI_MODELS[i] + ': ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 200);
      console.warn(lastErr);
    }
    Utilities.sleep(5000);
  }
  throw new Error('Gemini に接続できませんでした: ' + lastErr);
}

// ---------- LINE ----------

function fetchLineImage(messageId) {
  var res = UrlFetchApp.fetch('https://api-data.line.me/v2/bot/message/' + messageId + '/content', {
    headers: { Authorization: 'Bearer ' + prop().getProperty('LINE_TOKEN') }
  });
  return res.getBlob();
}

// 返信(無料)を試し、時間切れなどで失敗したらプッシュで送る
function send(ev, text) {
  if (reply(ev.replyToken, text)) return;
  var s = ev.source || {};
  push(s.groupId || s.roomId || s.userId, text);
}

function reply(replyToken, text) {
  var res = lineApi('reply', { replyToken: replyToken, messages: [{ type: 'text', text: text }] });
  return res.getResponseCode() === 200;
}

function push(to, text) {
  var res = lineApi('push', { to: to, messages: [{ type: 'text', text: text }] });
  if (res.getResponseCode() !== 200) throw new Error('LINE push 失敗: ' + res.getContentText());
}

function lineApi(kind, payload) {
  return UrlFetchApp.fetch('https://api.line.me/v2/bot/message/' + kind, {
    method: 'post', contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + prop().getProperty('LINE_TOKEN') },
    payload: JSON.stringify(payload), muteHttpExceptions: true
  });
}

function prop() {
  return PropertiesService.getScriptProperties();
}

// ---------- 動作確認用 ----------

// エディタで実行すると、Gemini の API キーが正しく設定されているか確認できます。
function テスト_設定確認() {
  var p = prop();
  console.log('LINE_TOKEN: ' + (p.getProperty('LINE_TOKEN') ? '設定済み' : '★未設定'));
  console.log('GEMINI_API_KEY: ' + (p.getProperty('GEMINI_API_KEY') ? '設定済み' : '★未設定'));
  console.log('TARGET_GROUP_ID: ' + (p.getProperty('TARGET_GROUP_ID') || '(未登録・任意)'));
}
