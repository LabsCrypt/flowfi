import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

// The root layout already renders <Navbar /> for every route (#2112), so the
// landing page must not render a second one. Stub the section components so
// this test only exercises the page's own markup.
vi.mock('@/components/Navbar', () => ({ Navbar: () => <nav data-testid="navbar" /> }));
vi.mock('@/components/Hero', () => ({ Hero: () => <section data-testid="hero" /> }));
vi.mock('@/components/Stats', () => ({ Stats: () => null }));
vi.mock('@/components/Features', () => ({ Features: () => null }));
vi.mock('@/components/HowItWorks', () => ({ HowItWorks: () => null }));
vi.mock('@/components/FAQ', () => ({ FAQ: () => null }));
vi.mock('@/components/Footer', () => ({ Footer: () => <footer data-testid="footer" /> }));

import Home from '../app/page';

describe('landing page (#2112)', () => {
  it('does not render its own Navbar on top of the layout one', () => {
    render(<Home />);

    expect(screen.queryByTestId('navbar')).not.toBeInTheDocument();
    expect(screen.getByTestId('hero')).toBeInTheDocument();
    expect(screen.getByTestId('footer')).toBeInTheDocument();
  });

  it('points the Launch App call to action at the dashboard', () => {
    render(<Home />);

    expect(screen.getByRole('link', { name: 'Launch App' })).toHaveAttribute('href', '/dashboard');
  });

  it('links only to routes that exist under src/app', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const appDir = path.resolve(__dirname, '..', 'app');
    const { container } = render(<Home />);

    const internal = Array.from(container.querySelectorAll('a[href^="/"]')).map(
      (a) => a.getAttribute('href')!,
    );
    expect(internal.length).toBeGreaterThan(0);
    for (const href of internal) {
      const route = path.join(appDir, href);
      expect(fs.existsSync(path.join(route, 'page.tsx')), `${href} has no page.tsx`).toBe(true);
    }
  });

  it('does not render the Contact Sales button, which had no action', () => {
    render(<Home />);

    expect(screen.queryByText(/contact sales/i)).not.toBeInTheDocument();
  });
});
