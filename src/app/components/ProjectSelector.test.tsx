import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ProjectSelector } from './ProjectSelector';
import { ServerUnavailableError } from '@/lib/dataProvider/azureProvider';

const protectedProject = { id: 'p1', name: 'UX Gilde', createdAt: '2026-12-03T00:00:00Z', hasPassword: true };

function setup(overrides: Partial<React.ComponentProps<typeof ProjectSelector>> = {}) {
  const props: React.ComponentProps<typeof ProjectSelector> = {
    projects: [protectedProject],
    onSelectProject: vi.fn(),
    onCreateProject: vi.fn().mockResolvedValue(undefined),
    onDeleteProject: vi.fn().mockResolvedValue(true),
    onUpdateProject: vi.fn(),
    onValidatePassword: vi.fn().mockResolvedValue(false),
    ...overrides,
  };
  render(<ProjectSelector {...props} />);
  return props;
}

async function submitPassword(pw: string) {
  fireEvent.click(screen.getByText('UX Gilde'));
  fireEvent.change(await screen.findByPlaceholderText('Passwort eingeben'), { target: { value: pw } });
  fireEvent.click(screen.getByRole('button', { name: 'Öffnen' }));
}

afterEach(cleanup);

describe('ProjectSelector password dialog', () => {
  it('says "Falsches Passwort" when the password is wrong', async () => {
    setup({ onValidatePassword: vi.fn().mockResolvedValue(false) });
    await submitPassword('nope');
    expect(await screen.findByText('Falsches Passwort')).toBeTruthy();
  });

  it('says the server is unreachable instead of "Falsches Passwort" when the request fails', async () => {
    setup({ onValidatePassword: vi.fn().mockRejectedValue(new ServerUnavailableError()) });
    await submitPassword('right');
    expect(await screen.findByText(/Server nicht erreichbar/)).toBeTruthy();
    expect(screen.queryByText('Falsches Passwort')).toBeNull();
  });

  it('says so when there were too many attempts', async () => {
    setup({ onValidatePassword: vi.fn().mockRejectedValue(new ServerUnavailableError(429)) });
    await submitPassword('right');
    expect(await screen.findByText(/Zu viele Versuche/)).toBeTruthy();
  });
});

describe('ProjectSelector project list', () => {
  it('shows a load error with retry instead of "Noch keine Projekte" when the list failed to load', () => {
    const onRetry = vi.fn();
    setup({ projects: [], loadError: true, onRetryLoad: onRetry });
    expect(screen.queryByText(/Noch keine Projekte/)).toBeNull();
    expect(screen.getByText(/Server nicht erreichbar/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('keeps the create form open with an error when creating fails', async () => {
    setup({ projects: [], onCreateProject: vi.fn().mockRejectedValue(new ServerUnavailableError()) });
    fireEvent.click(screen.getByRole('button', { name: /Neues Projekt/ }));
    fireEvent.change(screen.getByPlaceholderText(/Q1 2024/), { target: { value: 'Neu' } });
    fireEvent.click(screen.getByRole('button', { name: 'Erstellen' }));
    expect(await screen.findByText(/nicht erstellt/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Erstellen' })).toBeTruthy();
  });
});
