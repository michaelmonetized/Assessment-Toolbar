(() => {
  if (!document.body) {
    return;
  }

  let mabarHidden = false;
  let shiftedFixedElements = [];

  const SKIP_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'LINK',
    'META',
    'NOSCRIPT',
    'TEMPLATE',
    'BR',
    'WBR',
    'OPTION',
    'OPTGROUP',
    'SOURCE',
    'TRACK',
    'PARAM',
  ]);
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const mabarToggleIconImageSrc = chrome.runtime.getURL('images/icon-16.png');

  function countImagesWithoutAlt() {
    const images = document.images;
    let count = 0;
    for (let i = 0; i < images.length; i++) {
      if (!images[i].hasAttribute('alt')) {
        count++;
      }
    }
    return count;
  }

  function toggleImagesWithoutAlt() {
    const images = document.images;
    for (let i = 0; i < images.length; i++) {
      const image = images[i];
      if (!image.hasAttribute('alt')) {
        image.classList.toggle('assessment-image-missing-alt');
      }
    }
  }

  function collectFixedCandidatesFromStyleSheets() {
    const selectors = [];

    function scanRules(rules, insideStyleRule) {
      for (let i = 0; i < rules.length; i++) {
        const rule = rules[i];
        if (rule.type === CSSRule.IMPORT_RULE) {
          return false;
        }
        if (rule.type === CSSRule.STYLE_RULE) {
          if (rule.style.getPropertyValue('all')) {
            return false;
          }
          const pos = rule.style.getPropertyValue('position');
          if (pos) {
            const trimmed = pos.trim().toLowerCase();
            if (
              trimmed.includes('var(') ||
              trimmed === 'inherit' ||
              trimmed === 'unset' ||
              trimmed === 'revert' ||
              trimmed === 'revert-layer'
            ) {
              return false;
            }
            if (trimmed === 'fixed') {
              const sel = rule.selectorText;
              if (sel && sel.includes('.marketing-assessments-bar-container')) {
                // Toolbar container sits outside <body> and is never shifted.
              } else if (
                insideStyleRule ||
                !sel ||
                sel.includes('&') ||
                sel.includes(':scope')
              ) {
                return false;
              } else {
                selectors.push(sel);
              }
            }
          }
          if (rule.cssRules && rule.cssRules.length > 0) {
            if (!scanRules(rule.cssRules, true)) {
              return false;
            }
          }
        } else if (rule.cssRules) {
          if (!scanRules(rule.cssRules, insideStyleRule)) {
            return false;
          }
        }
      }
      return true;
    }

    const sheets = document.styleSheets;
    for (let i = 0; i < sheets.length; i++) {
      const sheet = sheets[i];
      if (sheet.disabled) continue;
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        return null;
      }
      if (!scanRules(rules, false)) {
        return null;
      }
    }

    if (document.adoptedStyleSheets && document.adoptedStyleSheets.length > 0) {
      for (let i = 0; i < document.adoptedStyleSheets.length; i++) {
        try {
          if (!scanRules(document.adoptedStyleSheets[i].cssRules, false)) {
            return null;
          }
        } catch {
          return null;
        }
      }
    }

    const candidates = new Set();
    const inlineFixed = document.body.querySelectorAll('[style*="fixed" i]');
    for (let i = 0; i < inlineFixed.length; i++) {
      candidates.add(inlineFixed[i]);
    }

    for (let i = 0; i < selectors.length; i++) {
      try {
        const matched = document.body.querySelectorAll(selectors[i]);
        for (let j = 0; j < matched.length; j++) {
          candidates.add(matched[j]);
        }
      } catch {
        return null;
      }
    }

    return candidates;
  }

  function isTopFixed(element) {
    if (element.id === 'wpadminbar') {
      return false;
    }
    const style = window.getComputedStyle(element);
    if (style.position !== 'fixed') {
      return false;
    }
    const top = parseFloat(style.top);
    const insetBlockStart = parseFloat(style.insetBlockStart);
    return top < 40 && insetBlockStart < 40;
  }

  function findTopFixedElements() {
    const toShift = [];
    const candidates = collectFixedCandidatesFromStyleSheets();

    if (candidates !== null) {
      candidates.forEach((element) => {
        if (isTopFixed(element)) {
          toShift.push(element);
        }
      });
    } else {
      const allElements = document.body.getElementsByTagName('*');
      for (let i = 0; i < allElements.length; i++) {
        const element = allElements[i];
        if (
          SKIP_TAGS.has(element.tagName) ||
          (element.namespaceURI === SVG_NS && element.localName !== 'svg')
        ) {
          continue;
        }
        if (isTopFixed(element)) {
          toShift.push(element);
        }
      }
    }

    return toShift;
  }

  function applyFixedElementShift(toShift) {
    for (let i = 0; i < toShift.length; i++) {
      const element = toShift[i];
      shiftedFixedElements.push({
        element,
        prevMarginBlockStart: element.style.marginBlockStart,
      });
      element.style.marginBlockStart = '40px';
    }
  }

  function restoreFixedElements() {
    for (let i = 0; i < shiftedFixedElements.length; i++) {
      const { element, prevMarginBlockStart } = shiftedFixedElements[i];
      element.style.marginBlockStart = prevMarginBlockStart;
    }
    shiftedFixedElements = [];
  }

  function toggleMABar() {
    if (!mabarHidden) {
      mabarHidden = true;
      document.body.classList.add('marketing-assessments-bar-hidden');
      restoreFixedElements();
    } else {
      // Read before mutating body class so layout stays clean during reads.
      const toShift = findTopFixedElements();
      mabarHidden = false;
      document.body.classList.remove('marketing-assessments-bar-hidden');
      applyFixedElementShift(toShift);
    }
  }

  const mabarGetFaceBookSearchHref = () => {
    let name = prompt('Name');
    let location = prompt('Location');

    if (name && location) {
      window.open(`https://www.facebook.com/search/top?q=${name} ${location}`);
    }
  };

  const mabarGetGoogleNAPSearchHref = () => {
    let name = prompt('Name');
    let location = prompt('Location');
    let phone = prompt('Phone');

    if (name && location && phone) {
      window.open(`https://www.google.com/search?q=-site:${window.location.hostname} ${name} ${location} ${phone}`);
    }
  };

  function mabar_load() {
    const existing = document.getElementById('marketing-assessments-bar-container');
    if (existing) {
      return existing;
    }

    const countImagesWithoutAltText = countImagesWithoutAlt();
    const barhtml = `<div id="marketing-assessments-bar-container" class="marketing-assessments-bar-container">
      <div class="marketing-assessments-bar">
        <a href="https://www.spyfu.com/overview/domain?query=${location.hostname}" target="_blank" title="SpyFu"><img src="https://www.spyfu.com/next/raw_assets/favicon/favicon-16x16.png" alt="SpyFu"></a>
        <a href="https://www.siteliner.com/${location.hostname}" target="_blank" title="SiteLiner">⋯</a>
        <a href="https://search.google.com/test/rich-results?url=${location.hostname}" target="_blank" title="Rich Results">🤑</a>
        <a href="https://validator.schema.org/#url=${location.hostname}" target="_blank" title="Schema Validator">🗂️</a>
        <a href="https://search.google.com/test/mobile-friendly?url=${location.hostname}" target="_blank" title="Mobile Friendly">📱</a>
        <a href="https://pagespeed.web.dev/analysis?url=${encodeURIComponent(location.href)}" target="_blank" title="PageSpeed / Lighthouse">🚦</a>
        <a href="https://wave.webaim.org/report#/${location.hostname}" target="_blank" title="Wave Accessibility">♿️</a>
        <a href="https://web.archive.org/web/*/${location.href}" target="_blank" title="Wayback Machine">⏳</a>
        <a href="https://whois.com/whois/${location.hostname}" target="_blank" title="Whois">😳</a>
        <a href="https://www.brightlocal.com/local-search-results-checker/" target="_blank" title="BrightLocal">🗺️</a>
        <a href="https://www.seoreviewtools.com/keyword-density-checker/" target="_blank" title="Keyword Density">🏋️‍♀️</a>
        <a href="https://adwords.google.com/aw/keywordplanner/home" target="_blank" title="Keyword Planner">✅</a>
        <a href="https://moz.com/local/search" target="_blank" title="Moz Local">📍</a>
        <a href="https://wordcounter.net/website-word-count" target="_blank" title="Word Count">❡</a>
        <button class="mabar-facebook-search" title="Facebook Search">🤳</button>
        <button class="mabar-google-nap-search" title="Google NAP Search">🔍</button>
        <button class="marketing-assessments-bar-title"></button>
        <button class="marketing-assessments-bar-images">${countImagesWithoutAltText} imgs missing alt</button>
      </div>
      <button class="marketing-assessments-bar-toggle" title="Toggle Marketing Assessments Bar"><img src="${mabarToggleIconImageSrc}" alt="Toggle"></button>
    </div>`;

    /* insert into the html element after the body tag */
    document.body.insertAdjacentHTML('afterend', barhtml);
    const barContainer = document.body.nextElementSibling;
    const titleButton = barContainer.querySelector('.marketing-assessments-bar-title');
    if (titleButton) {
      titleButton.textContent = document.title;
    }

    const mabar_loaded = new Event('mabar_loaded');
    document.dispatchEvent(mabar_loaded);
    return barContainer;
  }

  // Read fixed elements while layout is clean, then apply all DOM/style writes together.
  const initialFixed = findTopFixedElements();
  document.body.classList.add('marketing-assessments-bar-enabled');
  const barContainer = mabar_load();
  applyFixedElementShift(initialFixed);

  if (barContainer) {
    barContainer.addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (!button || !barContainer.contains(button)) {
        return;
      }
      if (button.classList.contains('marketing-assessments-bar-toggle')) {
        toggleMABar();
      } else if (button.classList.contains('mabar-facebook-search')) {
        mabarGetFaceBookSearchHref();
      } else if (button.classList.contains('mabar-google-nap-search')) {
        mabarGetGoogleNAPSearchHref();
      } else if (button.classList.contains('marketing-assessments-bar-title')) {
        navigator.clipboard.writeText(document.title);
      } else if (button.classList.contains('marketing-assessments-bar-images')) {
        toggleImagesWithoutAlt();
      }
    });
  }

  // keyboard shortcut ctrl+alt+m
  document.addEventListener('keydown', (event) => {
    if (event.ctrlKey && event.altKey && event.key === 'm') {
      toggleMABar();
    }
  });
})();
