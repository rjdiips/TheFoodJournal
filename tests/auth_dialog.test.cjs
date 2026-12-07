/* Shared account dialog reducer, copy, and page view models.

   These pieces are deliberately pure so they can run in Node without a DOM.
   The native <dialog> wiring in web/js/auth/dialog.js is verified by hand in a
   browser; everything that decides what the user sees is tested here. */

const test = require('node:test');
const assert = require('node:assert/strict');

const DIALOG_STATE = '../web/js/auth/dialog-state.js';
const PAGE_STATE = '../web/js/auth/page-state.js';

const loadDialogState = () => import(DIALOG_STATE);
const loadPageState = () => import(PAGE_STATE);

function snapshot(status, extra = {}) {
  return {
    status,
    user: null,
    document: null,
    preview: null,
    resolution: null,
    returnToDeviceOnSignout: null,
    ...extra,
  };
}

function collisionPreview(device = {}, account = {}) {
  return {
    status: 'combine_required',
    device: { entries: 12, calorie_goal: 1800, ...device },
    account: { entries: 3, calorie_goal: 2200, ...account },
    return_to_device_on_signout: false,
  };
}

test('forgot password enters reset and success enters resetSent', async () => {
  const { reduceDialog } = await loadDialogState();

  const reset = reduceDialog({ mode: 'signin' }, { type: 'forgot' });
  assert.equal(reset.mode, 'reset');
  assert.equal(reduceDialog(reset, { type: 'resetSent' }).mode, 'resetSent');
});

test('sign-in and account creation switch in one dialog with one password field', async () => {
  const { reduceDialog } = await loadDialogState();

  const signup = reduceDialog({ mode: 'signin' }, { type: 'signup' });
  assert.equal(signup.mode, 'signup');
  assert.equal(signup.passwordFieldCount, 1);
  assert.equal(signup.confirmPasswordField, false);
  assert.equal(signup.passwordMinLength, 8);
  assert.equal(signup.canShowPassword, true);

  const shown = reduceDialog(signup, { type: 'togglePassword' });
  assert.equal(shown.showPassword, true);
  assert.equal(reduceDialog(shown, { type: 'togglePassword' }).showPassword, false);

  const signin = reduceDialog(signup, { type: 'signin' });
  assert.equal(signin.mode, 'signin');
  assert.equal(signin.passwordFieldCount, 1);
  assert.equal(signin.confirmPasswordField, false);
});

test('switching to signin or forgot hides a revealed password', async () => {
  const { reduceDialog } = await loadDialogState();

  const signup = reduceDialog({ mode: 'signin' }, { type: 'signup' });
  const shown = reduceDialog(signup, { type: 'togglePassword' });
  assert.equal(shown.showPassword, true, 'Show reveals the password on Create account');

  // "Sign in instead" must not keep the just-revealed password in cleartext.
  const signin = reduceDialog(shown, { type: 'signin' });
  assert.equal(signin.mode, 'signin');
  assert.equal(signin.showPassword, false);

  // The same reset applies when switching to the forgot/reset flow.
  const shownAgain = reduceDialog(signin, { type: 'togglePassword' });
  assert.equal(shownAgain.showPassword, true);
  const forgot = reduceDialog(shownAgain, { type: 'forgot' });
  assert.equal(forgot.mode, 'reset');
  assert.equal(forgot.showPassword, false);
});

test('password copy keeps Forgot password? inside the Password label', async () => {
  const { DIALOG_COPY } = await loadDialogState();

  assert.equal(DIALOG_COPY.passwordLabel, 'Password');
  assert.equal(DIALOG_COPY.forgotPassword, 'Forgot password?');
  assert.equal(DIALOG_COPY.forgotInsidePasswordLabel, true);
});

test('form values survive pre-submit re-renders without entering reducer state', async () => {
  const { mergeFieldValues, reduceDialog } = await loadDialogState();

  const typed = { email: 'person@example.com', password: 'correct horse' };
  assert.deepEqual(mergeFieldValues({ email: '', password: '' }, typed), typed);

  // Show/Hide and other field-less re-renders pass no replacement values.
  assert.deepEqual(mergeFieldValues(typed, {}), typed);
  assert.deepEqual(mergeFieldValues(typed, { email: 'person@example.com' }), typed);

  // An explicit empty value is a real clear, not a reason to restore stale text.
  assert.deepEqual(mergeFieldValues(typed, { email: '' }), {
    email: '',
    password: 'correct horse',
  });
  assert.deepEqual(mergeFieldValues(null, { email: 'a@b.co' }), {
    email: 'a@b.co',
    password: '',
  });

  // Switching screens returns only public state, never the password value.
  const signup = reduceDialog({ mode: 'signin', email: typed.email }, { type: 'signup' });
  assert.equal(signup.email, typed.email);
  assert.equal('password' in signup, false);
  assert.equal(JSON.stringify(signup).includes('correct horse'), false);
});


test('busy state restores the screen and safe error that failed', async () => {
  const { reduceDialog } = await loadDialogState();

  const busy = reduceDialog(
    { mode: 'signin', email: 'person@example.com' },
    { type: 'busy', action: 'signin' },
  );
  assert.equal(busy.mode, 'busy');
  assert.equal(busy.pendingAction, 'signin');
  assert.equal(busy.email, 'person@example.com');

  const failed = reduceDialog(busy, {
    type: 'fail',
    message: 'Email or password is incorrect.',
  });
  assert.equal(failed.mode, 'signin');
  assert.equal(failed.error, 'Email or password is incorrect.');
  assert.equal(failed.pendingAction, null);

  const conflict = reduceDialog(
    { mode: 'conflict' },
    { type: 'conflict', preview: collisionPreview() },
  );
  const choosing = reduceDialog(conflict, { type: 'choose', action: 'combine' });
  assert.equal(choosing.mode, 'busy');
  assert.equal(choosing.pendingAction, 'combine');

  const back = reduceDialog(choosing, { type: 'fail', message: 'Could not combine.' });
  assert.equal(back.mode, 'conflict');
  assert.equal(back.conflict.account.calorie_goal, 2200);
  assert.equal(back.error, 'Could not combine.');
});

test('dismissing closes the dialog and cancels only an unresolved authentication', async () => {
  const { reduceDialog, dismissalNeedsCancel } = await loadDialogState();

  const busy = reduceDialog({ mode: 'signin' }, { type: 'busy', action: 'signin' });
  const closed = reduceDialog(busy, { type: 'close' });
  assert.equal(closed.mode, 'closed');
  assert.equal(closed.pendingAction, null);

  assert.equal(dismissalNeedsCancel(busy, snapshot('resolving')), true);
  assert.equal(dismissalNeedsCancel({ mode: 'signin' }, snapshot('resolving')), true);
  assert.equal(
    dismissalNeedsCancel({ mode: 'conflict' }, snapshot('conflict')),
    true,
  );
  assert.equal(dismissalNeedsCancel({ mode: 'signin' }, snapshot('anonymous')), false);
  assert.equal(dismissalNeedsCancel({ mode: 'closed' }, snapshot('anonymous')), false);
  assert.equal(
    dismissalNeedsCancel({ mode: 'signin' }, snapshot('authenticated')),
    false,
  );
});

test('conflict actions are combine, use account, then not now', async () => {
  const { reduceDialog, conflictCopy } = await loadDialogState();
  const copy = conflictCopy(collisionPreview());
  assert.deepEqual(copy.actions, ['combine', 'use_account', 'not_now']);
  assert.equal(copy.combineLabel, 'Combine journals');
  assert.equal(copy.useAccountLabel, 'Use account journal');
  assert.equal(copy.notNowLabel, 'Not now');

  const conflict = reduceDialog(
    { mode: 'signin' },
    { type: 'conflict', preview: collisionPreview() },
  );
  const useAccount = reduceDialog(conflict, {
    type: 'choose',
    action: 'use account journal',
  });
  assert.equal(useAccount.pendingAction, 'use_account');
  assert.equal(useAccount.resume, 'conflict');

  const notNow = reduceDialog(conflict, { type: 'choose', action: 'not_now' });
  assert.equal(notNow.mode, 'closed');
});

test('collision copy shows both counts, both targets, and keeps the account goal', async () => {
  const { conflictCopy } = await loadDialogState();
  const copy = conflictCopy(collisionPreview());

  assert.equal(copy.deviceLabel, 'This device');
  assert.equal(copy.deviceEntries, '12 entries');
  assert.equal(copy.deviceTarget, 'Daily target: 1,800 calories');
  assert.equal(copy.accountLabel, 'Your account');
  assert.equal(copy.accountEntries, '3 entries');
  assert.equal(copy.accountTarget, 'Daily target: 2,200 calories');

  assert.equal(copy.deviceCount, 12);
  assert.equal(copy.deviceGoal, 1800);
  assert.equal(copy.accountCount, 3);
  assert.equal(copy.accountGoal, 2200);

  assert.match(copy.intro, /both have saved meals/i);
  assert.match(copy.intro, /synced journal/i);
  assert.match(copy.note, /nothing is deleted/i);
  assert.match(copy.note, /even if two look the same/i);
  assert.match(copy.combineNote, /all 15 entries/i);
  assert.match(copy.combineNote, /2,200 kcal target/i);
  assert.match(copy.useAccountNote, /3 synced entries/i);
  assert.match(copy.useAccountNote, /12 entries here/i);
});

test('unresolved startup conflict does not claim synced or auto-open', async () => {
  const { accountViewModel } = await loadPageState();
  const view = accountViewModel({ status: 'conflict' });

  assert.equal(view.synced, false);
  assert.equal(view.autoOpenDialog, false);
  assert.equal(view.label, 'Finish sign-in');
});

test('account view models follow the approved labels for every status', async () => {
  const { accountViewModel } = await loadPageState();

  const statuses = [
    'disabled', 'anonymous', 'resolving', 'conflict', 'authenticated', 'unavailable',
  ];
  for (const status of statuses) {
    const view = accountViewModel(snapshot(status));
    assert.equal(view.autoOpenDialog, false, `${status} must never auto-open`);
    assert.equal(view.status, status);
  }

  const disabled = accountViewModel(snapshot('disabled'));
  assert.equal(disabled.visible, false);
  assert.equal(disabled.label, null);
  assert.equal(disabled.synced, false);

  const anonymous = accountViewModel(snapshot('anonymous'));
  assert.equal(anonymous.visible, true);
  assert.equal(anonymous.label, 'Sign in');
  assert.equal(anonymous.synced, false);

  const conflict = accountViewModel(snapshot('conflict', { user: { uid: 'u1' } }));
  assert.equal(conflict.label, 'Finish sign-in');
  assert.equal(conflict.synced, false);

  const unavailable = accountViewModel(snapshot('unavailable', { user: { uid: 'u1' } }));
  assert.equal(unavailable.label, 'Sync unavailable');
  assert.equal(unavailable.synced, false);

  const synced = accountViewModel(snapshot('authenticated', {
    user: { uid: 'u1', email: 'alex@example.com', displayName: 'Alex' },
    document: { calorie_goal: 2000, entries: [{ id: 'e1' }] },
  }));
  assert.equal(synced.visible, true);
  assert.equal(synced.synced, true);
  assert.equal(synced.label, null, 'signed in, the masthead shows only the initials bubble');
  assert.equal(synced.initial, 'A');
  assert.equal(synced.name, 'Alex');
});

test('authenticated without a read document is never shown as synced', async () => {
  const { accountViewModel } = await loadPageState();
  const view = accountViewModel(snapshot('authenticated', {
    user: { uid: 'u1', email: 'alex@example.com', displayName: null },
    document: null,
  }));

  assert.equal(view.synced, false);
  assert.equal(view.label, 'Sync unavailable');
  assert.equal(view.initial, 'A');
});

test('history hides device restore for an account but keeps deletion available', async () => {
  const { historyViewModel } = await loadPageState();

  const account = historyViewModel(snapshot('authenticated', {
    user: { uid: 'u1' },
    document: { calorie_goal: 2000, entries: [] },
  }));
  assert.equal(account.deviceMode, false);
  assert.equal(account.restoreDeviceId, false);
  assert.equal(account.deleteEntries, true);
  assert.equal(account.deleteJournal, true);
  assert.equal(account.accountBacked, true);
  assert.match(account.note, /account/i);

  const anonymous = historyViewModel(snapshot('anonymous'));
  assert.equal(anonymous.deviceMode, true);
  assert.equal(anonymous.restoreDeviceId, true);
  assert.equal(anonymous.deleteEntries, true);
  assert.equal(anonymous.deleteJournal, true);
  assert.equal(anonymous.accountBacked, false);

  const disabled = historyViewModel(snapshot('disabled'));
  assert.equal(disabled.restoreDeviceId, true);
  assert.equal(disabled.accountBacked, false);

  // Only a resolved account hides the device restore panel; an unresolved
  // conflict still has the device journal active.
  const conflict = historyViewModel(snapshot('conflict', { user: { uid: 'u1' } }));
  assert.equal(conflict.deviceMode, true);
  assert.equal(conflict.restoreDeviceId, true);
  assert.equal(conflict.accountBacked, false);
});

test('both view models tolerate a missing snapshot and never auto-open', async () => {
  const { accountViewModel, historyViewModel } = await loadPageState();

  const account = accountViewModel(null);
  assert.equal(account.autoOpenDialog, false);
  assert.equal(account.synced, false);

  const history = historyViewModel(null);
  assert.equal(history.autoOpenDialog, false);
  assert.equal(history.restoreDeviceId, true);
  assert.equal(history.deleteEntries, true);
});
