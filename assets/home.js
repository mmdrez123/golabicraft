const menu = document.querySelector('.menu-button');
const navigation = document.querySelector('#primary-nav');

function toggleMenu(open) {
  menu.setAttribute('aria-expanded', String(open));
  navigation.toggleAttribute('data-open', open);
}

menu.addEventListener('click', () => toggleMenu(menu.getAttribute('aria-expanded') !== 'true'));
navigation.addEventListener('click', event => {
  if (event.target.closest('a')) toggleMenu(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && menu.getAttribute('aria-expanded') === 'true') {
    toggleMenu(false);
    menu.focus();
  }
});

const copyStatus = document.querySelector('#copy-status');
let copyTimer;
for (const button of document.querySelectorAll('[data-copy-ip]')) {
  button.addEventListener('click', async () => {
    const address = button.parentElement.querySelector('code').textContent.trim();
    try {
      await navigator.clipboard.writeText(address);
      copyStatus.textContent = 'آدرس سرور کپی شد.';
    } catch {
      copyStatus.textContent = 'آدرس سرور: ' + address;
    }
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { copyStatus.textContent = ''; }, 4500);
  });
}

const recruitment = document.querySelector('#recruit-form');
recruitment.addEventListener('submit', event => {
  event.preventDefault();
  const data = new FormData(recruitment);
  const text = [
    'درخواست همکاری گلابی‌کرفت',
    'بازیکن: ' + data.get('player'),
    'نقش: ' + data.get('topic'),
    'توضیحات: ' + data.get('details')
  ].join('\n');
  const url = URL.createObjectURL(new Blob([text], {type:'text/plain;charset=utf-8'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'golabicraft-recruitment.txt';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  recruitment.querySelector('output').textContent = 'فایل آماده شد. آن را برای مدیریت ارسال کن.';
});
