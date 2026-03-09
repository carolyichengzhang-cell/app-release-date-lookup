const express = require('express');
const path = require('path');
const fetch = require('node-fetch');
const cheerio = require('cheerio');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// App Store lookup via iTunes API
async function lookupAppStore(bundleId) {
  try {
    const url = `https://itunes.apple.com/lookup?bundleId=${encodeURIComponent(bundleId)}`;
    const res = await fetch(url, { timeout: 15000 });
    const data = await res.json();
    if (data.resultCount > 0) {
      const result = data.results[0];
      return {
        found: true,
        name: result.trackName,
        releaseDate: result.releaseDate,
        currentVersionReleaseDate: result.currentVersionReleaseDate,
        version: result.version,
        developer: result.artistName,
        icon: result.artworkUrl100,
        storeUrl: result.trackViewUrl,
      };
    }
    return { found: false };
  } catch (err) {
    return { found: false, error: err.message };
  }
}

// Google Play lookup via web scraping
async function lookupGooglePlay(packageName) {
  try {
    const url = `https://play.google.com/store/apps/details?id=${encodeURIComponent(packageName)}&hl=en&gl=us`;
    const res = await fetch(url, {
      timeout: 15000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });

    if (res.status === 404) {
      return { found: false };
    }

    const html = await res.text();

    if (html.length < 5000) {
      return { found: false, error: 'Page blocked or not found' };
    }

    const $ = cheerio.load(html);

    // Extract app name
    const name = $('h1[itemprop="name"] span').first().text()
      || $('h1 span').first().text()
      || $('h1').first().text()
      || '';

    // Extract icon
    const icon = $('img[itemprop="image"]').attr('src')
      || $('img[alt="Icon image"]').attr('src')
      || '';

    // Extract developer
    const developer = $('a[href*="developer"] span').first().text()
      || $('div.Vbfug a span').first().text()
      || '';

    let releaseDate = null;
    let updatedDate = null;

    // Primary method: Extract from AF_initDataCallback ds:5 block
    // The ds:5 block contains structured app data with dates
    // Pattern: first date after "appgame_ratings" is release date,
    //          second date (near version info) is updated date
    const dsRegex = /AF_initDataCallback\(\{key:\s*'ds:5'.*?data:([\s\S]*?)\}\);/;
    const dsMatch = html.match(dsRegex);
    if (dsMatch) {
      const dsData = dsMatch[1];
      // Extract all "Month DD, YYYY" date strings
      const datePattern = /\["([A-Z][a-z]{2}\s+\d{1,2},\s+\d{4})"/g;
      const dates = [];
      let m;
      while ((m = datePattern.exec(dsData)) !== null) {
        dates.push(m[1]);
      }
      // First date = release date, second date = updated date
      if (dates.length >= 1) {
        releaseDate = dates[0];
      }
      if (dates.length >= 2) {
        updatedDate = dates[1];
      }
    }

    // Fallback method 1: parse from HTML div elements
    if (!releaseDate) {
      // "Released on" label with class lXlx5
      $('div.lXlx5').each((_, el) => {
        const label = $(el).text().trim();
        const value = $(el).next('div').text().trim();
        if (label === 'Released on' && value) {
          releaseDate = value;
        }
        if (label === 'Updated on' && value && !updatedDate) {
          updatedDate = value;
        }
      });
    }

    // Fallback method 2: regex on raw HTML for any date patterns near labels
    if (!releaseDate) {
      const relMatch = html.match(/Released on<\/div><div[^>]*>([^<]+)/i);
      if (relMatch) {
        releaseDate = relMatch[1].trim();
      }
    }
    if (!updatedDate) {
      const updMatch = html.match(/Updated on<\/div><div[^>]*>([^<]+)/i);
      if (updMatch) {
        updatedDate = updMatch[1].trim();
      }
    }

    // Fallback method 3: scan all AF_initDataCallback blocks for dates
    if (!releaseDate) {
      const allDsRegex = /AF_initDataCallback\(\{key:\s*'ds:\d+'.*?data:([\s\S]*?)\}\);/g;
      const allDates = [];
      let blockMatch;
      while ((blockMatch = allDsRegex.exec(html)) !== null) {
        const blockData = blockMatch[1];
        const dp = /\["([A-Z][a-z]{2}\s+\d{1,2},\s+\d{4})"/g;
        let dm;
        while ((dm = dp.exec(blockData)) !== null) {
          allDates.push(dm[1]);
        }
      }
      if (allDates.length > 0) {
        // Sort by date, earliest is likely the release date
        allDates.sort((a, b) => new Date(a) - new Date(b));
        releaseDate = allDates[0];
        if (allDates.length > 1) {
          updatedDate = updatedDate || allDates[allDates.length - 1];
        }
      }
    }

    return {
      found: !!(name || releaseDate),
      name: name.trim(),
      releaseDate: releaseDate || null,
      updatedDate: updatedDate || null,
      developer: developer.trim(),
      icon,
      storeUrl: `https://play.google.com/store/apps/details?id=${packageName}`,
    };
  } catch (err) {
    return { found: false, error: err.message };
  }
}

// API endpoint: batch lookup
app.post('/api/lookup', async (req, res) => {
  const { bundleIds } = req.body;

  if (!bundleIds || !Array.isArray(bundleIds) || bundleIds.length === 0) {
    return res.status(400).json({ error: 'Please provide an array of bundleIds' });
  }

  if (bundleIds.length > 50) {
    return res.status(400).json({ error: 'Maximum 50 bundle IDs per request' });
  }

  const results = await Promise.all(
    bundleIds.map(async (id) => {
      const trimmedId = id.trim();
      if (!trimmedId) return null;

      const [appStore, googlePlay] = await Promise.all([
        lookupAppStore(trimmedId),
        lookupGooglePlay(trimmedId),
      ]);

      return {
        bundleId: trimmedId,
        appStore,
        googlePlay,
      };
    })
  );

  res.json({ results: results.filter(Boolean) });
});

// Single lookup endpoint
app.get('/api/lookup/:bundleId', async (req, res) => {
  const bundleId = req.params.bundleId;

  const [appStore, googlePlay] = await Promise.all([
    lookupAppStore(bundleId),
    lookupGooglePlay(bundleId),
  ]);

  res.json({
    bundleId,
    appStore,
    googlePlay,
  });
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
