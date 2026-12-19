import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const pushMock = vi.fn();
vi.mock('next/navigation', () => ({
    useRouter: () => ({ push: pushMock }),
}));

const useStreamEventsMock = vi.fn();
vi.mock('@/hooks/useStreamEvents', () => ({
    useStreamEvents: (...args: unknown[]) => useStreamEventsMock(...args),
}));

// Imported after the mock registrations above.
import { NotificationDropdown } from './NotificationDropdown';

const PUBLIC_KEY = 'GDQERNIEDLE6SCKEAPO3ULKK5QQKFM3UIJMJQNBMKXPQR6HDYQTM2WO';

const mockStream = (overrides: { events?: unknown[]; connected?: boolean } = {}) => {
    useStreamEventsMock.mockReturnValue({
        events: overrides.events ?? [],
        connected: overrides.connected ?? true,
        error: null,
        reconnecting: false,
        clearEvents: vi.fn(),
    });
};

const openDropdown = async () => {
    await userEvent.click(screen.getByRole('button', { name: /notifications/i }));
    return screen.getByRole('dialog', { name: 'Notifications' });
};

describe('NotificationDropdown empty state', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('explains that there is nothing to show when the list is empty', async () => {
        mockStream();
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);

        await openDropdown();

        expect(screen.getByTestId('notifications-empty-state')).toBeInTheDocument();
        expect(screen.getByText('No notifications yet')).toBeInTheDocument();
        expect(
            screen.getByText(/You're all caught up\. Stream activity will show up here\./),
        ).toBeInTheDocument();
    });

    it('does not leave the dropdown body blank', async () => {
        mockStream();
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);

        const dialog = await openDropdown();

        // The header and footer always render; the point of this assertion is
        // that the scrollable list region itself carries explanatory copy.
        expect(screen.getByTestId('notifications-empty-state').textContent?.trim()).not.toBe('');
        expect(dialog).toHaveTextContent('Notifications');
        expect(dialog).toHaveTextContent('View All Activity');
    });

    it('disables the bell while the event stream is disconnected', () => {
        mockStream({ connected: false });
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);

        expect(screen.getByRole('button', { name: /notifications/i })).toBeDisabled();
    });

    it('renders notifications instead of the empty state once events arrive', async () => {
        mockStream({
            events: [
                {
                    type: 'created',
                    data: { streamId: 7 },
                    timestamp: 1_700_000_000_000,
                },
            ],
        });
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);

        await openDropdown();

        expect(await screen.findByText('New stream #7 created')).toBeInTheDocument();
        expect(screen.queryByTestId('notifications-empty-state')).not.toBeInTheDocument();
    });
});

describe('NotificationDropdown unread badge', () => {
    const bell = () => screen.getByRole('button', { name: /^notifications/i });

    // Event objects are reused between renders, exactly like useStreamEvents,
    // which prepends new events to the same buffered objects.
    const makeEvent = (streamId: number, timestamp = 1_700_000_000_000 + streamId) => ({
        type: 'created',
        data: { streamId },
        timestamp,
    });

    // Lets the queued notification updates settle.
    const flush = () => act(async () => {});

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('increments by exactly one per new event while closed', async () => {
        const first = makeEvent(1);
        mockStream({ events: [first] });
        const { rerender } = render(<NotificationDropdown publicKey={PUBLIC_KEY} />);
        await flush();
        expect(bell()).toHaveAccessibleName('Notifications, 1 unread');

        const second = makeEvent(2);
        mockStream({ events: [second, first] });
        rerender(<NotificationDropdown publicKey={PUBLIC_KEY} />);
        await flush();
        expect(bell()).toHaveAccessibleName('Notifications, 2 unread');

        const third = makeEvent(3);
        mockStream({ events: [third, second, first] });
        rerender(<NotificationDropdown publicKey={PUBLIC_KEY} />);
        await flush();
        expect(bell()).toHaveAccessibleName('Notifications, 3 unread');
    });

    it('does not resurrect cleared unread counts when the dropdown closes', async () => {
        mockStream({ events: [makeEvent(2), makeEvent(1)] });
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);
        await flush();
        expect(bell()).toHaveAccessibleName('Notifications, 2 unread');

        await openDropdown();
        expect(bell()).toHaveAccessibleName('Notifications');

        await userEvent.click(screen.getByRole('button', { name: 'Close notifications' }));
        await flush();
        expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
        expect(bell()).toHaveAccessibleName('Notifications');

        // Re-opening and closing again keeps the count at zero too.
        await openDropdown();
        await userEvent.click(bell());
        await flush();
        expect(bell()).toHaveAccessibleName('Notifications');
    });

    it('does not count events that arrive while the dropdown is open', async () => {
        const first = makeEvent(1);
        mockStream({ events: [first] });
        const { rerender } = render(<NotificationDropdown publicKey={PUBLIC_KEY} />);
        await flush();
        await openDropdown();

        const second = makeEvent(2);
        mockStream({ events: [second, first] });
        rerender(<NotificationDropdown publicKey={PUBLIC_KEY} />);
        await flush();
        expect(await screen.findByText('New stream #2 created')).toBeInTheDocument();

        await userEvent.click(screen.getByRole('button', { name: 'Close notifications' }));
        await flush();
        expect(bell()).toHaveAccessibleName('Notifications');

        mockStream({ events: [makeEvent(3), second, first] });
        rerender(<NotificationDropdown publicKey={PUBLIC_KEY} />);
        await flush();
        expect(bell()).toHaveAccessibleName('Notifications, 1 unread');
    });

    it('keeps every same-type event that shares a millisecond timestamp', async () => {
        const timestamp = 1_700_000_000_000;
        mockStream({
            events: [makeEvent(9, timestamp), makeEvent(8, timestamp), makeEvent(7, timestamp)],
        });
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);
        await flush();
        expect(bell()).toHaveAccessibleName('Notifications, 3 unread');

        await openDropdown();
        expect(screen.getByText('New stream #9 created')).toBeInTheDocument();
        expect(screen.getByText('New stream #8 created')).toBeInTheDocument();
        expect(screen.getByText('New stream #7 created')).toBeInTheDocument();
    });
});

describe('NotificationDropdown malformed SSE amounts', () => {
    const bell = () => screen.getByRole('button', { name: /^notifications/i });
    const flush = () => act(async () => {});

    const amountEvent = (amount: unknown, type = 'withdrawn') => ({
        type,
        data: { streamId: 5, amount, tokenSymbol: 'USDC' },
        timestamp: 1_700_000_000_000,
    });

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('renders a notification instead of crashing when amounts are malformed', async () => {
        mockStream({
            events: [amountEvent('12.5'), amountEvent('not-a-number'), amountEvent(undefined)],
        });
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);
        await flush();

        await openDropdown();

        // One rendered message per buffered event, none of them dropped by a
        // throw. (findByText would itself throw on the three expected matches.)
        expect(await screen.findAllByText('You received 0 USDC from stream #5')).toHaveLength(3);
    });

    it('formats integer amounts with the token default decimals', async () => {
        mockStream({ events: [amountEvent('1234500007')] });
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);
        await flush();

        await openDropdown();

        expect(
            await screen.findByText('You received 123.4500007 USDC from stream #5'),
        ).toBeInTheDocument();
    });

    it('marks buffered notifications as read the moment the dropdown opens', async () => {
        mockStream({ events: [amountEvent('10000000000', 'created')] });
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);
        await flush();
        expect(bell()).toHaveAccessibleName('Notifications, 1 unread');

        // Open and immediately close again: the read-marking must have happened
        // on the open transition, not only once the closure settles.
        await userEvent.click(bell());
        await userEvent.click(bell());
        await flush();

        expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
        expect(bell()).toHaveAccessibleName('Notifications');
    });
});

describe('NotificationDropdown keyboard and screen reader support (#1636)', () => {
    const bell = () => screen.getByRole('button', { name: /^notifications/i });

    beforeEach(() => {
        vi.clearAllMocks();
        mockStream();
    });

    it('reports aria-expanded accurately as it opens and closes', async () => {
        const user = userEvent.setup();
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);

        expect(bell()).toHaveAttribute('aria-expanded', 'false');
        expect(bell()).toHaveAttribute('aria-haspopup', 'dialog');
        expect(bell()).not.toHaveAttribute('aria-controls');

        await user.click(bell());
        expect(bell()).toHaveAttribute('aria-expanded', 'true');

        await user.click(bell());
        expect(bell()).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
    });

    it('points aria-controls at the open panel', async () => {
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);

        const panel = await openDropdown();

        expect(panel.id).not.toBe('');
        expect(bell()).toHaveAttribute('aria-controls', panel.id);
    });

    it('closes on Escape and returns focus to the bell', async () => {
        const user = userEvent.setup();
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);

        await openDropdown();
        // Move focus into the panel, as a keyboard user would.
        screen.getByRole('button', { name: 'Close notifications' }).focus();
        await user.keyboard('{Escape}');

        expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
        expect(bell()).toHaveAttribute('aria-expanded', 'false');
        expect(bell()).toHaveFocus();
    });

    it('opens from the keyboard and closes again with Escape', async () => {
        const user = userEvent.setup();
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);

        bell().focus();
        await user.keyboard('{Enter}');
        expect(screen.getByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();

        await user.keyboard('{Escape}');
        expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
        expect(bell()).toHaveFocus();

        // Reopening works, and aria-expanded follows.
        await user.keyboard(' ');
        expect(bell()).toHaveAttribute('aria-expanded', 'true');
    });

    it('returns focus to the bell when the close button is used', async () => {
        const user = userEvent.setup();
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);

        await openDropdown();
        await user.click(screen.getByRole('button', { name: 'Close notifications' }));

        expect(bell()).toHaveFocus();
        expect(bell()).toHaveAttribute('aria-expanded', 'false');
    });

    it('ignores Escape while closed', async () => {
        const user = userEvent.setup();
        render(
            <>
                <input aria-label="elsewhere" />
                <NotificationDropdown publicKey={PUBLIC_KEY} />
            </>,
        );

        screen.getByLabelText('elsewhere').focus();
        await user.keyboard('{Escape}');

        expect(screen.getByLabelText('elsewhere')).toHaveFocus();
    });

    it('announces new notifications politely and stays silent when there are none', async () => {
        const events = [
            { type: 'created', data: { streamId: 1 }, timestamp: 1_700_000_000_001 },
            { type: 'created', data: { streamId: 2 }, timestamp: 1_700_000_000_002 },
        ];
        mockStream({ events });
        render(<NotificationDropdown publicKey={PUBLIC_KEY} />);
        await act(async () => {});

        const live = screen.getByTestId('notifications-live-region');
        expect(live).toHaveAttribute('aria-live', 'polite');
        expect(live).toHaveAttribute('role', 'status');
        expect(live).toHaveTextContent('2 new notifications');

        // Opening marks them read; the region empties rather than saying "0".
        await openDropdown();
        expect(live).toHaveTextContent(/^$/);
    });
});
