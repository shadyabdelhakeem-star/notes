/* ============================================================
   extract.js — قراءة محتوى الملفات في المتصفح
   pdf.js للـ PDF · mammoth للـ docx · SheetJS للـ xlsx/xls · DOMParser للـ html
   مفيش OCR ومفيش .doc القديم — بيرجّع unreadable وبيتحفظ الأصل.
   ============================================================ */
(function () {
  var CDN = {
    pdf: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js',
    pdfW: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js',
    mammoth: 'https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js',
    xlsx: 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js'
  };
  var loading = {};
  function loadScript(url) {
    if (loading[url]) return loading[url];
    loading[url] = new Promise(function (res, rej) {
      var s = document.createElement('script');
      s.src = url;
      s.onload = function () { res(); };
      s.onerror = function () { delete loading[url]; rej(new Error('net')); };
      document.head.appendChild(s);
    });
    return loading[url];
  }

  function ext(name) {
    var m = /\.([a-z0-9]+)$/i.exec(name || '');
    return m ? m[1].toLowerCase() : '';
  }

  /* ---------- PDF ---------- */
  function pdfLines(items) {
    var rows = {};
    items.forEach(function (it) {
      if (!it.str) return;
      var y = Math.round(it.transform[5] / 2) * 2;
      (rows[y] = rows[y] || []).push(it);
    });
    var ys = Object.keys(rows).map(Number).sort(function (a, b) { return b - a; });
    return ys.map(function (y) {
      var arr = rows[y], ar = 0, la = 0;
      arr.forEach(function (it) {
        for (var i = 0; i < it.str.length; i++) {
          var c = it.str.charCodeAt(i);
          if (c >= 0x0600 && c <= 0x06FF) ar++;
          else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) la++;
        }
      });
      var rtl = ar >= la;
      arr.sort(function (a, b) { return rtl ? (b.transform[4] - a.transform[4]) : (a.transform[4] - b.transform[4]); });
      return arr.map(function (i) { return i.str; }).join('').trim();
    }).join('\n');
  }

  async function extractPdf(buf, onProgress) {
    await loadScript(CDN.pdf);
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = CDN.pdfW;
    var doc = await window.pdfjsLib.getDocument({ data: buf }).promise;
    var pages = [];
    for (var p = 1; p <= doc.numPages; p++) {
      var page = await doc.getPage(p);
      var tc = await page.getTextContent();
      pages.push(pdfLines(tc.items));
      if (onProgress) onProgress(p, doc.numPages);
    }
    var text = pages.join('\n\n').normalize('NFKC');
    return { text: text, pages: doc.numPages };
  }

  /* ---------- DOCX ---------- */
    async function extractDocx(buf) {
    await loadScript(CDN.mammoth);
    var r = await window.mammoth.convertToHtml({ arrayBuffer: buf });
    var doc = new DOMParser().parseFromString(r.value || '', 'text/html');
    var lines = [];

    function clean(s) { return s.replace(/\s+/g, ' ').trim(); }

    // نص العنصر مع مسافة عند كل <br> أو بلوك داخلي عشان الكلمات ما تلزقش في بعض
    function flat(node, skipNested) {
      var out = '';
      Array.prototype.forEach.call(node.childNodes, function (n) {
        if (n.nodeType === 3) { out += n.nodeValue; return; }
        if (n.nodeType !== 1) return;
        if (skipNested && /^(UL|OL|TABLE)$/.test(n.tagName)) return;
        if (/^(BR|P|DIV|H[1-6]|UL|OL|LI|TABLE|THEAD|TBODY|TR|TD|TH)$/.test(n.tagName)) out += ' ' + flat(n, skipNested) + ' ';
        else out += flat(n, skipNested);
      });
      return out;
    }

    function pushLine(s) {
      s = clean(s);
      if (s) lines.push(s);
    }

    // كل صف في سطر — الخلايا المدموجة بتسيب مكانها فاضي عشان الأعمدة ما تتزحزحش
    function pushTable(table) {
      var carry = [];
      lines.push('');
      Array.prototype.forEach.call(table.rows, function (row) {
        var cells = [], c = 0;

        Array.prototype.forEach.call(row.cells, function (cell) {
          while (carry[c] > 0) { carry[c]--; cells[c++] = ''; }
          var cols = cell.colSpan || 1, down = (cell.rowSpan || 1) - 1;
          for (var k = 0; k < cols; k++) {
            cells[c] = k ? '' : clean(flat(cell));
            carry[c++] = down;
          }
        });
        for (; c < carry.length; c++) {
          if (carry[c] > 0) carry[c]--;
          cells[c] = '';
        }
        while (cells.length && !cells[cells.length - 1]) cells.pop();
        if (cells.length) lines.push(cells.join(' | '));
      });
      lines.push('');
    }

    function walk(node) {
      if (node.nodeType === 3) { pushLine(node.nodeValue); return; }
      if (node.nodeType !== 1) return;
      if (node.tagName === 'TABLE') { pushTable(node); return; }
      if (node.tagName === 'UL' || node.tagName === 'OL') {
        Array.prototype.forEach.call(node.children, walk);
        return;
      }
      if (node.tagName === 'LI') {
        // سطر للبند نفسه، وبعده القوائم أو الجداول اللي جواه
        pushLine(flat(node, true));
        Array.prototype.forEach.call(node.children, function (n) {
          if (/^(UL|OL|TABLE)$/.test(n.tagName)) walk(n);
        });

        return;
      }
      pushLine(flat(node));
    }

    Array.prototype.forEach.call(doc.body.childNodes, walk);
    return { text: lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() };
  }

  /* ---------- XLSX / XLS ---------- */
  async function extractSheet(buf) {
    await loadScript(CDN.xlsx);
    var wb = window.XLSX.read(new Uint8Array(buf), { type: 'array' });
    var out = [];
    wb.SheetNames.forEach(function (name) {
      var ws = wb.Sheets[name];
      var csv = window.XLSX.utils.sheet_to_csv(ws, { blankrows: false });
      out.push('### ' + name + '\n' + csv.trim());
    });
    return { text: out.join('\n\n'), sheets: wb.SheetNames.length };
  }

  /* ---------- HTML ---------- */
  function extractHtml(text) {
    var d = new DOMParser().parseFromString(text, 'text/html');
    d.querySelectorAll('script,style,noscript,head').forEach(function (n) { n.remove(); });
    var BLOCK = { P: 1, DIV: 1, LI: 1, TR: 1, BR: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, UL: 1, OL: 1, TABLE: 1, SECTION: 1, ARTICLE: 1, TD: 1, TH: 1 };
    var out = '';
    (function walk(node) {
      if (!node) return;
      for (var i = 0; i < node.childNodes.length; i++) {
        var c = node.childNodes[i];
        if (c.nodeType === 3) { out += c.nodeValue.replace(/\s+/g, ' '); }
        else if (c.nodeType === 1) {
          var tag = c.tagName;
          if (tag === 'BR') { out += '\n'; continue; }
          walk(c);
          if (BLOCK[tag]) out += '\n'; else out += ' ';
        }
      }
    })(d.body);
    var lines = out.split('\n').map(function (s) { return s.replace(/[ \t]+/g, ' ').trim(); })
      .filter(function (s) { return s.length > 0; });
    return { text: lines.join('\n') };
  }

  /* ---------- جودة النص العربي (للتقدير) ---------- */
  function arabicQuality(text) {
    var words = (text || '').split(/\s+/).filter(function (w) { return /[\u0600-\u06FF]/.test(w); });
    if (words.length < 12) return 1;
    var startsAl = 0, endsTa = 0, oddStart = 0, shaped = 0;
    words.forEach(function (w) {
      if (w.indexOf('ال') === 0) startsAl++;
      if (/[ةه]$/.test(w)) endsTa++;
      if (/^[ةى]/.test(w)) oddStart++;
    });
    for (var i = 0; i < (text || '').length; i++) {
      var c = text.charCodeAt(i);
      if (c >= 0xFE70 && c <= 0xFEFF) shaped++;
    }
    var score = (startsAl / words.length) * 2 + (endsTa / words.length);
    if (oddStart / words.length > 0.22) score = 0;
    if (shaped > 0) score = 0;
    return Math.min(1, score);
  }

  /* ---------- الواجهة ---------- */
  window.FWX = {
    ext: ext,
    supported: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'html', 'htm', 'txt', 'csv', 'md', 'json'],
    isImage: function (file) { return /^image\//.test(file.type || '') || /\.(jpe?g|png|gif|webp|heic)$/i.test(file.name || ''); },

    async extract(file, onProgress) {
      var e = ext(file.name);
      var res = { text: '', approx: false, unreadable: false, why: '', pages: 0, sheets: 0 };
      try {
        if (e === 'pdf' || file.type === 'application/pdf') {
          var buf = await file.arrayBuffer();
          var r = await extractPdf(buf, onProgress);
          res.text = r.text; res.pages = r.pages || 0;
        } else if (e === 'docx') {
          res.text = (await extractDocx(await file.arrayBuffer())).text;
        } else if (e === 'xlsx' || e === 'xls') {
          var s = await extractSheet(await file.arrayBuffer());
          res.text = s.text; res.sheets = s.sheets || 0;
        } else if (e === 'html' || e === 'htm') {
          res.text = extractHtml(await file.text()).text;
        } else if (e === 'txt' || e === 'csv' || e === 'md' || e === 'json') {
          res.text = (await file.text()).trim();
        } else if (e === 'doc') {
          res.unreadable = true;
          res.why = 'صيغة Word القديمة (.doc) — محتاجة تتحفظ .docx';
        } else if (this.isImage(file)) {
          res.unreadable = true;
          res.why = 'صورة — مفيش قراءة نصوص للصور';
        } else {
          res.unreadable = true;
          res.why = 'صيغة مش مدعومة للقراءة';
        }
      } catch (err) {
        res.unreadable = true;
        res.why = (err && err.message === 'net') ? 'محتاج نت لتحميل أداة القراءة' : 'مش قادر أقرا المحتوى';
      }
      if (!res.unreadable) {
        res.text = (res.text || '').trim();
        if (!res.text) { res.unreadable = true; res.why = 'الملف مفيهوش نص مقروء (ممكن يكون صور)'; }
        else {
          if (e === 'pdf' || file.type === 'application/pdf') {
            var q = arabicQuality(res.text);
            if (q < 0.2) { res.approx = true; res.why = 'النص مستخرج آليًا — يحتاج مراجعة'; }
          }
        }
      }
      return res;
    },

    /* ملخص وكلمات مفتاحية وتصنيف من النص */
    analyse: function (text) {
      var t = (text || '').replace(/\s+/g, ' ').trim();
      var words = t.split(' ').filter(function (w) { return w.length > 1; });
      var summary = words.slice(0, 22).join(' ');
      if (words.length > 22) summary += '…';
      var stop = { 'في': 1, 'من': 1, 'على': 1, 'اللي': 1, 'ده': 1, 'دي': 1, 'مع': 1, 'عن': 1, 'إن': 1, 'ان': 1, 'ما': 1, 'لا': 1, 'هو': 1, 'هي': 1, 'كل': 1, 'بس': 1, 'زي': 1, 'او': 1, 'أو': 1, 'و': 1, 'يكون': 1, 'تبقى': 1 };
      var freq = {};
      words.forEach(function (w) {
        w = w.replace(/[.,،؛:!؟"()\-]/g, '');
        if (w.length < 4 || stop[w]) return;
        freq[w] = (freq[w] || 0) + 1;
      });
      var keywords = Object.keys(freq).sort(function (a, b) { return freq[b] - freq[a] || b.length - a.length; }).slice(0, 6);
      return { summary: summary, keywords: keywords, category: this.categoryOf(t) };
    },

    categoryOf: function (text) {
      var t = ' ' + (text || '') + ' ';
      var rules = [
        ['طفايات', ['طفاي', 'طفاية', 'طفايه', 'بودرة', 'اسطوانة', 'أسطوانة']],
        ['لوحات إرشادية', ['لوح', 'يفط', 'يفطة', 'ارشاد', 'إرشاد', 'مخطط', 'مخرج', 'لوجو', 'شعار', 'مشمع', 'جرس']],
        ['كهرباء', ['كهرب', 'انذار', 'إنذار', 'سلك', 'اسلاك', 'أسلاك', 'ماس', 'ups', 'يوبي اس', 'تابلوه']],
        ['نظافة', ['نظاف', 'تنظيف', 'زجاج', 'لاصق', 'لزق', 'خربش', 'بقع', 'ترميم']],
        ['صيانة', ['صيان', 'يتصلح', 'تصليح', 'باب', 'مسمار', 'مسامير', 'تثبيت', 'تركيب', 'معجون']]
      ];
      var best = 'أخرى', bestN = 0;
      rules.forEach(function (r) {
        var n = 0;
        r[1].forEach(function (k) { if (t.indexOf(k) >= 0) n++; });
        if (n > bestN) { bestN = n; best = r[0]; }
      });
      return best;
    }
  };
})();
