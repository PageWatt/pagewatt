/* PageWatt theme, before first paint: inline this in <head>, before any stylesheet. Reads the saved
   choice (localStorage "pw-theme": light | dark | system) and sets <html data-theme>. "system" or
   nothing saved: no attribute, so tokens.css follows prefers-color-scheme. Also marks <html class="js">. */
(function(){var d=document.documentElement;d.classList.add('js');try{var t=localStorage.getItem('pw-theme');if(t==='light'||t==='dark')d.dataset.theme=t}catch(e){}})();
