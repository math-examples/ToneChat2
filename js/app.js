/*
 * ToneChat application logic (prototype)
 *
 * Responsibilities: screen switching, session state, serialised transmissions
 * (ACK waits and retries), incoming frame handling, and status messages.
 * Message text lives only in memory for the current page session.
 */
(function () {
  'use strict';

  var NS = window.ToneChat;

  function $(id) {
    return document.getElementById(id);
  }

  function showFatal(message) {
    var box = $('welcome-notice');
    if (box) {
      box.textContent = message;
      box.className = 'notice notice--error';
      box.hidden = false;
    }
    var button = $('connect-btn');
    if (button) {
      button.disabled = true;
    }
  }

  if (!NS || !NS.Protocol || !NS.Audio) {
    showFatal('ToneChat could not load its scripts. Check that js/protocol.js and js/audio.js sit next to index.html.');
    return;
  }

  var P = NS.Protocol;
  var A = NS.Audio;

  var GUARD_MS = 350;
  var BACKOFF_MIN_MS = 400;
  var BACKOFF_RANGE_MS = 600;
  var NOTICE_MS = 4500;
  var ERROR_NOTICE_MS = 9000;
  var DECODE_HOLD_MS = 2500;
  var DECODE_NOTICE_GAP_MS = 6000;

  var els = {
    welcome: $('screen-welcome'),
    chat: $('screen-chat'),
    form: $('connect-form'),
    name: $('display-name'),
    connectBtn: $('connect-btn'),
    welcomeNotice: $('welcome-notice'),
    partner: $('partner-name'),
    pill: $('status-pill'),
    notice: $('notice'),
    list: $('message-list'),
    composer: $('composer'),
    input: $('composer-input'),
    byteCount: $('byte-count'),
    sendBtn: $('send-btn'),
    listenBtn: $('listen-btn'),
    resetBtn: $('reset-btn')
  };

  var STATUS_TEXT = {
    idle: 'Not connected',
    connecting: 'Connecting…',
    listening: 'Listening',
    connected: 'Connected',
    sending: 'Sending…',
    retrying: 'Retrying…',
    delivered: 'Delivered',
    failed: 'Failed, try again',
    decoding: 'Couldn’t read that sound',
    stopped: 'Listening stopped'
  };

  var session = {
    active: false,
    connected: false,
    partnerName: '',
    myName: '',
    outSeq: 0,
    lastInSeq: 0,
    pendingSends: 0
  };

  var messages = [];
  var nextMessageId = 1;
  var pendingAck = null;
  var queue = Promise.resolve();
  var statusKind = 'idle';
  var decodeTimer = null;
  var noticeTimer = null;
  var welcomeNoticeTimer = null;
  var lastDecodeNoticeAt = 0;

  var listener = A.createListener({
    onFrame: handleFrame,
    onDecodeError: handleDecodeError
  });

  function delay(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  /* ---------- Status, notices, and messages ---------- */

  function setStatus(kind, attempt) {
    statusKind = kind;
    var text = STATUS_TEXT[kind] || kind;
    if (kind === 'retrying' && attempt) {
      text = 'Retrying (' + attempt + ' of ' + P.MAX_ATTEMPTS + ')…';
    }
    els.pill.textContent = text;
    els.pill.setAttribute('data-state', kind);
  }

  function restoreStatus() {
    if (!session.active) {
      setStatus('idle');
    } else if (!listener.isRunning()) {
      setStatus('stopped');
    } else {
      setStatus(session.connected ? 'connected' : 'listening');
    }
  }

  function showNotice(message, tone, holdMs) {
    els.notice.textContent = message;
    els.notice.className = 'notice notice--' + (tone || 'info');
    els.notice.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(function () {
      els.notice.hidden = true;
    }, holdMs || NOTICE_MS);
  }

  function showWelcomeNotice(message, tone) {
    els.welcomeNotice.textContent = message;
    els.welcomeNotice.className = 'notice notice--' + (tone || 'info');
    els.welcomeNotice.hidden = false;
    clearTimeout(welcomeNoticeTimer);
    if (tone !== 'error') {
      welcomeNoticeTimer = setTimeout(function () {
        els.welcomeNotice.hidden = true;
      }, NOTICE_MS);
    }
  }

  function messageForError(err) {
    switch (err && err.code) {
      case 'denied':
        return 'Microphone access is blocked. Allow the microphone for this site in your browser settings, then reload the page.';
      case 'insecure':
        return 'Microphone access needs HTTPS or localhost. Open ToneChat from a secure address, not a file path or plain http:// address.';
      case 'unsupported':
        return 'This browser doesn’t support the audio features ToneChat needs. Try the latest Safari on iPhone or Chrome on Android.';
      case 'nomic':
        return 'No microphone could be opened. Check that another app isn’t using it.';
      default:
        return 'Something went wrong while starting the microphone. Please try again.';
    }
  }

  function reportError(err) {
    var message = messageForError(err);
    if (session.active) {
      showNotice(message, 'error', ERROR_NOTICE_MS);
    } else {
      showWelcomeNotice(message, 'error');
    }
  }

  function metaText(message) {
    if (message.from === 'them') {
      return session.partnerName || 'Partner';
    }
    switch (message.status) {
      case 'sending':
        return 'Sending…';
      case 'retrying':
        return 'Retrying…';
      case 'delivered':
        return 'Delivered';
      case 'failed':
        return 'Not delivered';
      default:
        return '';
    }
  }

  function renderMessages() {
    var list = els.list;
    list.textContent = '';
    if (messages.length === 0) {
      var empty = document.createElement('p');
      empty.className = 'messages__empty';
      empty.textContent = 'No messages yet. Once you’re connected, write something short and tap Send by sound.';
      list.appendChild(empty);
      return;
    }
    messages.forEach(function (message) {
      var row = document.createElement('div');
      row.className = 'bubble-row bubble-row--' + (message.from === 'me' ? 'me' : 'them');

      var bubble = document.createElement('div');
      bubble.className = 'bubble bubble--' + (message.from === 'me' ? 'me' : 'them');

      var text = document.createElement('p');
      text.className = 'bubble__text';
      text.textContent = message.text;

      var meta = document.createElement('p');
      meta.className = 'bubble__meta';
      meta.textContent = metaText(message);

      bubble.appendChild(text);
      bubble.appendChild(meta);
      row.appendChild(bubble);
      list.appendChild(row);
    });
    list.scrollTop = list.scrollHeight;
  }

  function addMessage(from, text, status) {
    var message = { id: nextMessageId++, from: from, text: text, status: status };
    messages.push(message);
    renderMessages();
    return message;
  }

  function updateMessage(message, status) {
    message.status = status;
    renderMessages();
  }

  function byteCountText() {
    return P.byteLength(els.input.value) + ' / ' + P.MAX_PAYLOAD + ' bytes';
  }

  function enforceLimit() {
    var value = els.input.value;
    var changed = false;
    while (P.byteLength(value) > P.MAX_PAYLOAD) {
      value = Array.from(value).slice(0, -1).join('');
      changed = true;
    }
    if (changed) {
      els.input.value = value;
    }
  }

  function updateComposer() {
    var bytes = P.byteLength(els.input.value);
    els.byteCount.textContent = byteCountText();
    els.byteCount.className = bytes >= P.MAX_PAYLOAD ? 'over' : '';
    els.sendBtn.disabled =
      !session.connected ||
      !listener.isRunning() ||
      session.pendingSends > 0 ||
      els.input.value.trim().length === 0;
    els.listenBtn.disabled = session.pendingSends > 0;
    els.resetBtn.disabled = session.pendingSends > 0;
  }

  function showChat() {
    els.welcome.hidden = true;
    els.chat.hidden = false;
    window.scrollTo(0, 0);
  }

  function showWelcome() {
    els.chat.hidden = true;
    els.welcome.hidden = false;
    window.scrollTo(0, 0);
  }

  /* ---------- Serialised transmissions and ACK handling ---------- */

  function enqueue(job) {
    var next = queue.then(job).catch(function () {});
    queue = next;
    return next;
  }

  function awaitAck(seq) {
    return new Promise(function (resolve) {
      var timer = setTimeout(function () {
        if (pendingAck && pendingAck.seq === seq) {
          pendingAck = null;
        }
        resolve(null);
      }, P.ACK_TIMEOUT_MS);
      pendingAck = {
        seq: seq,
        done: function (payload) {
          clearTimeout(timer);
          pendingAck = null;
          resolve({ payload: payload });
        }
      };
    });
  }

  /* Plays one frame. The listener is paused during playback so we don't hear ourselves. */
  async function playFrame(type, seq, payload, afterPlay) {
    listener.pause();
    try {
      await A.playSymbols(P.buildTransmission(type, seq, payload));
      if (afterPlay) {
        afterPlay();
      }
    } finally {
      await delay(GUARD_MS);
      listener.resume();
    }
  }

  async function sendReliable(type, seq, payload, onAttempt) {
    for (var attempt = 1; attempt <= P.MAX_ATTEMPTS; attempt++) {
      if (onAttempt) {
        onAttempt(attempt);
      }
      var ackWait = null;
      try {
        await playFrame(type, seq, payload, function () {
          ackWait = awaitAck(seq);
        });
      } catch (err) {
        return { ok: false, reason: 'audio' };
      }
      var ack = ackWait ? await ackWait : null;
      if (ack) {
        return { ok: true, payload: ack.payload };
      }
      if (attempt < P.MAX_ATTEMPTS) {
        await delay(BACKOFF_MIN_MS + Math.random() * BACKOFF_RANGE_MS);
      }
    }
    return { ok: false, reason: 'no-ack' };
  }

  function queueAck(seq, payload) {
    enqueue(function () {
      return playFrame(P.TYPE_ACK, seq, payload).catch(function () {});
    });
  }

  function nextSeq() {
    session.outSeq = (session.outSeq % 255) + 1;
    return session.outSeq;
  }

  /* ---------- Incoming frames ---------- */

  function setPartner(name) {
    var clean = String(name || '').trim().slice(0, P.MAX_NAME) || 'Partner';
    var first = !session.connected;
    session.connected = true;
    session.partnerName = clean;
    els.partner.textContent = clean;
    if (first) {
      showNotice('Connected with ' + clean + '. Write a short message and tap Send by sound.', 'success', NOTICE_MS);
    }
    if (session.pendingSends === 0) {
      restoreStatus();
    }
    renderMessages();
    updateComposer();
  }

  function handleFrame(frame) {
    if (!session.active) {
      return;
    }

    if (frame.type === P.TYPE_ACK) {
      if (frame.seq === 0 && frame.payload.length > 0) {
        setPartner(P.decodeText(frame.payload));
      }
      if (pendingAck && pendingAck.seq === frame.seq) {
        pendingAck.done(frame.payload);
      }
      return;
    }

    if (frame.type === P.TYPE_HELLO) {
      setPartner(P.decodeText(frame.payload));
      queueAck(0, P.encodeText(session.myName));
      return;
    }

    if (frame.type === P.TYPE_DATA) {
      if (!session.connected) {
        setPartner('');
      }
      // A repeated sequence number means our ACK was lost: acknowledge again, show nothing new.
      if (frame.seq !== session.lastInSeq) {
        session.lastInSeq = frame.seq;
        addMessage('them', P.decodeText(frame.payload), 'received');
        showNotice('New message from ' + session.partnerName + '.', 'info', 3000);
      }
      queueAck(frame.seq, new Uint8Array(0));
    }
  }

  function handleDecodeError(reason) {
    if (!session.active || session.pendingSends > 0) {
      return;
    }
    setStatus('decoding');
    clearTimeout(decodeTimer);
    decodeTimer = setTimeout(function () {
      if (session.pendingSends === 0) {
        restoreStatus();
      }
    }, DECODE_HOLD_MS);

    var now = Date.now();
    if (now - lastDecodeNoticeAt > DECODE_NOTICE_GAP_MS) {
      lastDecodeNoticeAt = now;
      var hint = reason === 'checksum'
        ? 'A sound arrived but failed its checksum. Move the phones closer and reduce background noise.'
        : 'Couldn’t read a sound. Keep the phones close together and reduce background noise.';
      showNotice(hint, 'info', NOTICE_MS);
    }
  }

  /* ---------- Connect, send, and listening controls ---------- */

  async function startSession(name) {
    try {
      await listener.start();
    } catch (err) {
      els.connectBtn.disabled = false;
      showWelcomeNotice(messageForError(err), 'error');
      return;
    }

    session.active = true;
    session.connected = false;
    session.partnerName = '';
    session.myName = name;
    session.outSeq = 0;
    session.lastInSeq = 0;
    els.partner.textContent = 'Waiting for a partner';
    els.connectBtn.disabled = false;
    hideWelcomeNoticeNow();
    showChat();
    setStatus('connecting');
    showNotice('Tap Connect on the other phone too. Hold the phones 10 to 30 cm apart.', 'info', ERROR_NOTICE_MS);
    renderMessages();
    updateComposer();

    var result = await enqueue(function () {
      return sendReliable(P.TYPE_HELLO, 0, P.encodeText(name));
    });

    if (!session.connected) {
      restoreStatus();
      if (listener.isRunning()) {
        showNotice('No partner yet. Tap Connect on the other phone. ToneChat keeps listening here.', 'info', ERROR_NOTICE_MS);
      }
    }
    return result;
  }

  function hideWelcomeNoticeNow() {
    clearTimeout(welcomeNoticeTimer);
    els.welcomeNotice.hidden = true;
  }

  function onConnectSubmit(event) {
    event.preventDefault();
    if (session.active) {
      return;
    }
    var name = els.name.value.trim();
    var problem = P.validateName(name);
    if (problem) {
      showWelcomeNotice(problem, 'error');
      els.name.focus();
      return;
    }
    if (!A.isSupported()) {
      showWelcomeNotice('This browser doesn’t support the audio features ToneChat needs. Try the latest Safari on iPhone or Chrome on Android.', 'error');
      return;
    }
    if (!window.isSecureContext) {
      showWelcomeNotice(messageForError({ code: 'insecure' }), 'error');
      return;
    }
    // startSession is called synchronously so the AudioContext is created inside this user gesture.
    els.connectBtn.disabled = true;
    showWelcomeNotice('Asking for microphone access…', 'info');
    startSession(name);
  }

  function onSendSubmit(event) {
    event.preventDefault();
    if (els.sendBtn.disabled) {
      return;
    }
    var text = els.input.value.trim();
    if (!text) {
      return;
    }
    var bytes = P.encodeText(text);
    if (bytes.length > P.MAX_PAYLOAD) {
      showNotice('That message is too long for one sound burst. Shorten it to ' + P.MAX_PAYLOAD + ' bytes.', 'error', ERROR_NOTICE_MS);
      return;
    }

    var seq = nextSeq();
    var message = addMessage('me', text, 'sending');
    els.input.value = '';
    session.pendingSends++;
    setStatus('sending');
    updateComposer();

    enqueue(async function () {
      var result = await sendReliable(P.TYPE_DATA, seq, bytes, function (attempt) {
        if (attempt === 1) {
          setStatus('sending');
        } else {
          updateMessage(message, 'retrying');
          setStatus('retrying', attempt);
        }
      });

      session.pendingSends--;
      if (result.ok) {
        updateMessage(message, 'delivered');
        setStatus('delivered');
      } else {
        updateMessage(message, 'failed');
        setStatus('failed');
        if (!els.input.value) {
          els.input.value = text;
          enforceLimit();
        }
        showNotice(
          result.reason === 'audio'
            ? 'Couldn’t play the sound. Check the volume and the ringer or silent switch.'
            : 'No confirmation from the other phone. Move closer, reduce noise, and try again.',
          'error',
          ERROR_NOTICE_MS
        );
      }
      updateComposer();
      setTimeout(function () {
        if (session.pendingSends === 0) {
          restoreStatus();
        }
      }, DECODE_HOLD_MS);
    });
  }

  async function onListenToggle() {
    if (session.pendingSends > 0) {
      return;
    }
    if (listener.isRunning()) {
      listener.stop();
      els.listenBtn.textContent = 'Start listening';
      restoreStatus();
      showNotice('Listening stopped. Messages can’t be sent or received until you start listening again.', 'info', ERROR_NOTICE_MS);
    } else {
      try {
        await listener.start();
        els.listenBtn.textContent = 'Stop listening';
        restoreStatus();
      } catch (err) {
        reportError(err);
      }
    }
    updateComposer();
  }

  function onLeave() {
    if (session.pendingSends > 0) {
      return;
    }
    listener.stop();
    clearTimeout(decodeTimer);
    clearTimeout(noticeTimer);
    pendingAck = null;
    messages = [];
    session.active = false;
    session.connected = false;
    session.partnerName = '';
    session.myName = '';
    session.outSeq = 0;
    session.lastInSeq = 0;
    els.input.value = '';
    els.listenBtn.textContent = 'Stop listening';
    els.name.value = '';
    els.notice.hidden = true;
    renderMessages();
    updateComposer();
    showWelcome();
    setStatus('idle');
  }

  function onInputChange() {
    enforceLimit();
    updateComposer();
  }

  function init() {
    els.form.addEventListener('submit', onConnectSubmit);
    els.composer.addEventListener('submit', onSendSubmit);
    els.input.addEventListener('input', onInputChange);
    els.listenBtn.addEventListener('click', onListenToggle);
    els.resetBtn.addEventListener('click', onLeave);
    els.name.addEventListener('input', hideWelcomeNoticeNow);
    window.addEventListener('pagehide', function () {
      listener.stop();
    });

    setStatus('idle');
    renderMessages();
    updateComposer();

    if (!A.isSupported()) {
      showWelcomeNotice('This browser doesn’t support the audio features ToneChat needs. Try the latest Safari on iPhone or Chrome on Android.', 'error');
      els.connectBtn.disabled = true;
    }
  }

  init();
})();
