/* Shared menu helper for the public pages.
   - The "Student Login" button in the menu ([data-auth-link]) becomes
     "My Portal" for a logged-in student, or "Admin Panel" for the admin.
   - Pages whose <body> has data-site-nav get the mobile menu drawer from here
     (the older pages have their own inline drawer script). */
(function () {
  var links = document.querySelectorAll('[data-auth-link]');
  if (links.length) {
    fetch('api/me.php', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (d) {
      var u = d && d.user;
      if (!u) return;
      links.forEach(function (a) {
        if (u.is_admin) { a.textContent = 'Admin Panel'; a.href = 'admin/index.php'; }
        else { a.textContent = 'My Portal'; a.href = 'portal.html'; }
      });
    }).catch(function () {});
  }

  if (!document.body.hasAttribute('data-site-nav')) return;
  var toggle = document.getElementById('pMobileToggle');
  var nav = document.getElementById('pNav');
  var overlay = document.getElementById('pNavOverlay');
  if (!toggle || !nav) return;
  function closeMenu() {
    toggle.classList.remove('active');
    toggle.setAttribute('aria-expanded', 'false');
    nav.classList.remove('open');
    if (overlay) overlay.classList.remove('open');
    document.body.style.overflow = '';
  }
  toggle.addEventListener('click', function () {
    if (nav.classList.contains('open')) { closeMenu(); return; }
    toggle.classList.add('active');
    toggle.setAttribute('aria-expanded', 'true');
    nav.classList.add('open');
    if (overlay) overlay.classList.add('open');
    document.body.style.overflow = 'hidden';
  });
  if (overlay) overlay.addEventListener('click', closeMenu);
  nav.querySelectorAll('.p-nav-link').forEach(function (l) { l.addEventListener('click', closeMenu); });
})();
