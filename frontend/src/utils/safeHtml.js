import DOMPurify from 'dompurify';

const OPTIONS = {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'img', 'video', 'audio', 'source', 'picture']
};

const render = (el, { value, oldValue }) => {
    if (value !== oldValue) el.innerHTML = DOMPurify.sanitize(value ?? '', OPTIONS);
};

/** Replacement for v-html: reports contain names from external systems and must not run scripts. */
export const vSafeHtml = { beforeMount: render, updated: render };
