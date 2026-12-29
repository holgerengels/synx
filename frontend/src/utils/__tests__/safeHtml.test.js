import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import { vSafeHtml } from '../safeHtml.js';

const mountHtml = html => mount({
    props: ['html'],
    directives: { safeHtml: vSafeHtml },
    template: '<div v-safe-html="html"></div>'
}, { props: { html } });

describe('v-safe-html', () => {
    it.each([
        '<img src=x onerror="alert(1)">',
        '<script>alert(1)</script>',
        '<a href="javascript:alert(1)">x</a>',
        '<span onclick="alert(1)">x</span>',
        '<form action="https://evil.test"><input name="password"></form>'
    ])('removes %s', (html) => {
        expect(mountHtml(html).html()).not.toMatch(/alert|evil|<img|<input/);
    });

    it('keeps the markup used by reports and re-sanitizes updates', async () => {
        const wrapper = mountHtml('<ul style="margin: 0px;"><li><span style="color: red;">Neu: 3</span></li></ul>');
        expect(wrapper.element.innerHTML).toBe('<ul style="margin: 0px;"><li><span style="color: red;">Neu: 3</span></li></ul>');

        await wrapper.setProps({ html: 'neu<img src=x onerror="alert(1)">' });
        expect(wrapper.element.innerHTML).toBe('neu');
    });

    it('renders empty values as empty', () => {
        expect(mountHtml(null).element.innerHTML).toBe('');
    });
});
