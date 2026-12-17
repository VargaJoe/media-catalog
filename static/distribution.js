(() => {
    const terms = document.getElementById('distribution-terms');
    terms.closest('details').addEventListener('toggle', async event => {
        if (!event.target.open || terms.textContent) return;
        try {
            const response = await fetch('/static/terms.txt');
            if (!response.ok) throw new Error('Terms unavailable');
            terms.textContent = await response.text();
        } catch {
            terms.textContent = 'A szöveg nem érhető el. A feltételeket a csomag LICENSE, NOTICE.md és licenses/MediaCatalog-artwork.txt fájljai tartalmazzák.';
        }
    });
})();
