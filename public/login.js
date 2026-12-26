'use strict';

const form = document.getElementById('gate');
const input = document.getElementById('password');
const submit = document.getElementById('submit');
const errBox = document.getElementById('err');

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errBox.textContent = '';
  const password = input.value;
  if (!password) {
    errBox.textContent = '请输入口令';
    return;
  }
  submit.disabled = true;
  submit.textContent = '验证中…';
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    if (res.ok) {
      location.replace('/');
      return;
    }
    const data = await res.json().catch(() => ({}));
    errBox.textContent = data.error || `验证失败（${res.status}）`;
  } catch (e) {
    errBox.textContent = '网络错误：' + e.message;
  }
  submit.disabled = false;
  submit.textContent = '进入';
  input.select();
});
