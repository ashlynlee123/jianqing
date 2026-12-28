/* 见青 · 线上版共享脚本：Supabase 客户端（邮箱OTP登录）、API 客户端、Toast、确认框 */

/* ---------- Supabase 客户端 ---------- */
var jzSupabase = window.supabase.createClient(JZ_CONFIG.SUPABASE_URL, JZ_CONFIG.SUPABASE_ANON_KEY);

/* Edge Function 入口：/api/xxx -> {SUPABASE_URL}/functions/v1/api/xxx */
function jzFuncUrl(path) {
  return JZ_CONFIG.SUPABASE_URL.replace(/\/+$/, "") + "/functions/v1" + path;
}

/* ---------- 登录态 ----------
 * 同步读取用本地缓存（页面脚本加载时立即可用）；
 * 权威状态由 Supabase 维护，后台自动刷新过期 token。
 */
var JZ = {
  _token: "",
  token: function () { return JZ._token; },
  email: function () { return localStorage.getItem("jz_email") || ""; },
  loggedIn: function () { return !!JZ._token; },
  login: function (token, email) {
    JZ._token = token;
    localStorage.setItem("jz_email", email);
  },
  logoutLocal: function () {
    JZ._token = "";
    localStorage.removeItem("jz_email");
  }
};

/* 页面加载时：先从 supabase-js 持久化的会话里同步恢复 token，再后台刷新 */
(function jzInitSession() {
  try {
    var ref = new URL(JZ_CONFIG.SUPABASE_URL).hostname.split(".")[0];
    var raw = localStorage.getItem("sb-" + ref + "-auth-token");
    if (raw) {
      var s = JSON.parse(raw);
      if (s && s.access_token && s.expires_at && s.expires_at * 1000 > Date.now() + 30000) {
        JZ._token = s.access_token;
        if (s.user && s.user.email && !localStorage.getItem("jz_email")) {
          localStorage.setItem("jz_email", s.user.email);
        }
      }
    }
  } catch (e) { /* 忽略 */ }
  // 后台校验/刷新会话（过期自动换新的 access_token）
  jzSupabase.auth.getSession().then(function (r) {
    var sess = r && r.data && r.data.session;
    if (sess && sess.access_token) {
      JZ._token = sess.access_token;
      if (sess.user && sess.user.email) localStorage.setItem("jz_email", sess.user.email);
      jzRenderAccount();
    } else if (JZ._token) {
      // 本地缓存还在，但 Supabase 会话已失效 -> 视为未登录
      JZ.logoutLocal();
      jzRenderAccount();
    }
  }).catch(function () { /* 网络异常时沿用本地缓存 */ });
})();

/* 取一个可用的 access_token（过期时由 supabase-js 自动刷新） */
async function jzFreshToken() {
  try {
    var r = await jzSupabase.auth.getSession();
    var sess = r && r.data && r.data.session;
    if (sess && sess.access_token) {
      JZ._token = sess.access_token;
      return sess.access_token;
    }
  } catch (e) { /* 忽略，回落到缓存 */ }
  return JZ._token;
}

/* 带鉴权的请求头（供流式 fetch 等场景使用） */
async function jzAuthHeaders() {
  var token = await jzFreshToken();
  var headers = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = "Bearer " + token;
  return headers;
}

/**
 * 统一 API 请求（打向 Supabase Edge Function）。成功返回解析后的 JSON；失败抛出 { status, message }。
 * 401 时自动清掉本地登录态。
 */
async function jzApi(path, opts) {
  opts = opts || {};
  var headers = await jzAuthHeaders();
  var res;
  try {
    res = await fetch(jzFuncUrl(path), {
      method: opts.method || "GET",
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    });
  } catch (e) {
    throw { status: 0, message: "网络好像断了，检查一下连接" };
  }
  var data = null;
  try { data = await res.json(); } catch (e) { /* 空响应 */ }
  if (!res.ok) {
    if (res.status === 401) {
      JZ.logoutLocal();
      try { await jzSupabase.auth.signOut(); } catch (e2) { /* 忽略 */ }
      jzRenderAccount();
    }
    throw { status: res.status, message: (data && data.message) || "请求失败，稍后再试" };
  }
  return data;
}

/* ---------- Toast ---------- */
function jzToast(msg, ms) {
  var t = document.querySelector(".toast");
  if (!t) {
    t = document.createElement("div");
    t.className = "toast";
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(t._timer);
  t._timer = setTimeout(function () { t.classList.remove("show"); }, ms || 2200);
}

/* ---------- 确认弹窗 ---------- */
function jzConfirm(opt) {
  var mask = document.createElement("div");
  mask.className = "confirm-mask";
  mask.innerHTML =
    '<div class="confirm-dialog">' +
    "<h4>" + opt.title + "</h4>" +
    "<p>" + opt.body + "</p>" +
    '<div class="confirm-actions">' +
    '<button class="btn-ghost" data-x="0">再想想</button>' +
    '<button class="btn-danger" data-x="1">' + (opt.okText || "确定") + "</button>" +
    "</div></div>";
  document.body.appendChild(mask);
  requestAnimationFrame(function () { mask.classList.add("show"); });
  mask.addEventListener("click", function (e) {
    var x = e.target.getAttribute && e.target.getAttribute("data-x");
    if (x === "1") { close(); opt.onOk && opt.onOk(); }
    else if (x === "0" || e.target === mask) { close(); }
  });
  function close() {
    mask.classList.remove("show");
    setTimeout(function () { mask.remove(); }, 250);
  }
}

/* ---------- 登录弹窗（Supabase 邮箱 OTP 验证码流程） ---------- */
var JZ_REASONS = {
  account: "登录后即开启本次梳理",
  memory: "画像需要归属到你的账号",
  save: "登录后，这次梳理才能存进你的记录"
};

function jzOpenLogin(reasonKey, onSuccess) {
  var mask = document.createElement("div");
  mask.className = "login-mask";
  mask.innerHTML =
    '<div class="login-dialog">' +
    '<button class="login-close">✕</button>' +
    '<h1 class="login-brand">见青</h1>' +
    '<p class="login-slogan">借万物，看见自己</p>' +
    '<p class="login-reason">' + (JZ_REASONS[reasonKey] || JZ_REASONS.account) + "</p>" +
    '<div class="login-field"><label>邮箱</label>' +
    '<input type="email" class="jz-email" placeholder="you@example.com">' +
    '<p class="login-err jz-err-email">邮箱格式好像不对，再看一眼？</p></div>' +
    '<div class="login-field jz-code-wrap" style="display:none"><label>验证码</label>' +
    '<input type="text" class="jz-code" placeholder="6 位数字" maxlength="6">' +
    '<p class="login-err jz-err-code">验证码不对，再试一次</p></div>' +
    '<button class="btn-brass jz-send">发送验证码</button>' +
    '<p class="login-fineprint">专注表达你的感受与经历即可</p>' +
    "</div>";
  document.body.appendChild(mask);
  requestAnimationFrame(function () { mask.classList.add("show"); });

  var emailInput = mask.querySelector(".jz-email");
  var codeWrap = mask.querySelector(".jz-code-wrap");
  var codeInput = mask.querySelector(".jz-code");
  var sendBtn = mask.querySelector(".jz-send");
  var errEmail = mask.querySelector(".jz-err-email");
  var errCode = mask.querySelector(".jz-err-code");
  var step = 1;

  function close() {
    mask.classList.remove("show");
    setTimeout(function () { mask.remove(); }, 300);
  }
  mask.querySelector(".login-close").addEventListener("click", close);
  mask.addEventListener("click", function (e) { if (e.target === mask) close(); });

  sendBtn.addEventListener("click", async function () {
    if (step === 1) {
      var v = emailInput.value.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) {
        errEmail.classList.add("show");
        emailInput.focus();
        return;
      }
      errEmail.classList.remove("show");
      sendBtn.disabled = true;
      sendBtn.textContent = "发送中…";
      try {
        var r = await jzSupabase.auth.signInWithOtp({
          email: v,
          options: { shouldCreateUser: true }
        });
        if (r.error) throw r.error;
        step = 2;
        codeWrap.style.display = "block";
        sendBtn.disabled = false;
        sendBtn.textContent = "完成";
        jzToast("验证码已发送，去邮箱看看", 3000);
        codeInput.focus();
      } catch (e) {
        console.error("[见青] 验证码发送失败:", e);
        sendBtn.disabled = false;
        sendBtn.textContent = "发送验证码";
        var msg = (e && e.message) || "";
        var m = msg.match(/after (\d+) seconds?/i);
        if (m) {
          jzToast("发得太频繁了，" + m[1] + " 秒后再试", 3000);
        } else {
          jzToast(msg ? ("发送失败：" + msg) : "发送失败，稍后再试", 3500);
        }
      }
    } else {
      sendBtn.disabled = true;
      try {
        var r2 = await jzSupabase.auth.verifyOtp({
          email: emailInput.value.trim(),
          token: codeInput.value.trim(),
          type: "email"
        });
        if (r2.error) throw r2.error;
        var sess = r2.data && r2.data.session;
        JZ.login(sess && sess.access_token ? sess.access_token : "", emailInput.value.trim());
        close();
        jzRenderAccount();
        jzToast("已登录");
        onSuccess && onSuccess();
      } catch (e) {
        console.error("[见青] 验证码校验失败:", e);
        sendBtn.disabled = false;
        errCode.textContent = "验证码不对，再试一次";
        errCode.classList.add("show");
        codeInput.focus();
      }
    }
  });
}

/* ---------- 顶栏账号胶囊 ---------- */
function jzRenderAccount() {
  var el = document.querySelector(".account");
  if (!el) return;
  if (JZ.loggedIn()) {
    el.textContent = "退出登录";
    el.onclick = function () {
      jzConfirm({
        title: "退出登录？",
        body: JZ.email() + "<br>退出后本机记录仍在，下次登录可继续。",
        okText: "退出",
        onOk: async function () {
          try { await jzSupabase.auth.signOut(); } catch (e) { /* 忽略 */ }
          JZ.logoutLocal();
          jzRenderAccount();
          jzToast("已退出");
        }
      });
    };
  } else {
    el.textContent = "登录";
    el.onclick = function () { jzOpenLogin("account"); };
  }
}

/* 需要登录的页面入口：未登录先弹登录框，取消则回首页 */
function jzRequireLogin(onOk) {
  if (JZ.loggedIn()) { onOk(); return; }
  jzOpenLogin("account", onOk);
}

/* ---------- 底部导航 ---------- */
function jzMountNav(active) {
  var nav = document.createElement("nav");
  nav.className = "nav";
  nav.innerHTML =
    '<a href="index.html"' + (active === "home" ? ' class="on"' : "") + ">首页</a>" +
    '<a href="me.html"' + (active === "me" ? ' class="on"' : "") + ">我的</a>";
  document.body.appendChild(nav);
}

/* ---------- URL 参数 ---------- */
function jzParam(k, dft) {
  var m = new URLSearchParams(location.search).get(k);
  return m === null ? dft : m;
}
