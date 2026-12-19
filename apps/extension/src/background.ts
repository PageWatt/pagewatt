// After installing: shows the choice once. Nothing is turned on by itself.
chrome.runtime.onInstalled.addListener(d => { if (d.reason === 'install') void chrome.tabs.create({ url: 'popup.html?welcome' }); });
