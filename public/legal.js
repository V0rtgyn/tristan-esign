/* Interaksi halaman legal Tristan Esign: toggle tema, sorotan daftar isi,
   tahun footer, dan tombol cetak. Berkas eksternal agar patuh CSP
   script-src 'self' (tanpa skrip inline). */
(function () {
  var root = document.documentElement;
  try {
    var saved = localStorage.getItem('tc-theme');
    if (saved === 'light' || saved === 'dark') root.dataset.theme = saved;
  } catch (e) { /* localStorage tidak tersedia */ }

  var btn = document.getElementById('theme');
  if (btn) {
    btn.addEventListener('click', function () {
      var next = root.dataset.theme === 'dark' ? 'light' : 'dark';
      root.dataset.theme = next;
      try { localStorage.setItem('tc-theme', next); } catch (e) { /* abaikan */ }
    });
  }

  var printBtns = document.querySelectorAll('.print-btn');
  for (var i = 0; i < printBtns.length; i += 1) {
    printBtns[i].addEventListener('click', function () { window.print(); });
  }

  var links = [].slice.call(document.querySelectorAll('.toc a[href^="#"]'));
  var secs = links.map(function (a) {
    return document.getElementById(a.getAttribute('href').slice(1));
  }).filter(Boolean);
  if ('IntersectionObserver' in window && secs.length) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        links.forEach(function (a) { a.classList.remove('active'); });
        var a = links.filter(function (x) {
          return x.getAttribute('href') === '#' + en.target.id;
        })[0];
        if (a) a.classList.add('active');
      });
    }, { rootMargin: '-15% 0px -70% 0px', threshold: 0 });
    secs.forEach(function (s) { io.observe(s); });
  }

  var y = document.getElementById('year');
  if (y) y.textContent = new Date().getFullYear();
})();
