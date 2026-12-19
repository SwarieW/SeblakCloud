const register = document.body.dataset.register === 'true';
$('form').onsubmit = async e => {
  e.preventDefault();
  $('submit').disabled = true;
  try {
    const data = { email: $('email').value, password: $('password').value, role: 'admin' };
    if (register) {
      data.name = $('name').value;
      data.adminKey = $('adminKey').value;
    }
    await api('/api/auth/' + (register ? 'register' : 'login'), { method: 'POST', body: data });
    location.href = '/cook.html';
  } catch (err) {
    note('msg', err.message, true);
  } finally {
    $('submit').disabled = false;
  }
};
