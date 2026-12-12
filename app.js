/* ============================================
   WERKVERDELINGSAPP - JavaScript Application
   ============================================ */

// ============================================
// FIREBASE AUTHENTICATION
// ============================================

// Current authenticated user
let currentAuthUser = null;
let currentUserProfile = null;
let authInitialized = false;
let pendingLoginError = null;

// Allowed login roles (individual teamleden can no longer log in)
function isAuthorizedRole(rol) {
    return rol === 'admin' || rol === 'teamleider' || rol === 'onderwijsplanner';
}

// Normalize a docent object so legacy and new records share the exact same shape
function normalizeDocent(d) {
    const naam = (d.naam || d.afkorting || '').trim();
    const afkorting = (d.afkorting || naam).trim();
    const bruto = Number.isFinite(parseFloat(d.aanstellingBruto))
        ? parseFloat(d.aanstellingBruto)
        : (Number.isFinite(parseFloat(d.FTE)) ? parseFloat(d.FTE) : (Number.isFinite(parseFloat(d.aanstelling)) ? parseFloat(d.aanstelling) : 1.0));
    const inhouding = Number.isFinite(parseFloat(d.inhouding)) ? parseFloat(d.inhouding) : 0;
    const netto = Math.max(0, bruto - inhouding);
    return {
        id: d.id || generateId(),
        naam: naam,
        afkorting: afkorting,
        aanstellingBruto: bruto,
        inhouding: inhouding,
        aanstelling: netto,
        docenttype: d.docenttype || '',
        kleur: d.kleur || getRandomColor()
    };
}

// Shared docent sorting: by 2nd letter onwards, then 1st letter
function sortDocenten(list) {
    return [...(list || [])].sort((a, b) => {
        const nameA = (a.naam || a.afkorting || '').toLowerCase();
        const nameB = (b.naam || b.afkorting || '').toLowerCase();
        const keyA = nameA.slice(1) + nameA.charAt(0);
        const keyB = nameB.slice(1) + nameB.charAt(0);
        return keyA.localeCompare(keyB, 'nl');
    });
}

// Wait for Firebase to be ready
function waitForFirebase() {
    return new Promise((resolve) => {
        if (window.firebaseReady) {
            resolve();
        } else {
            window.addEventListener('firebase-ready', resolve, { once: true });
        }
    });
}

// Initialize auth state listener
async function initFirebaseAuth() {
    await waitForFirebase();

    const { onAuthStateChanged, signOut } = window.firebaseFunctions;
    const auth = window.firebaseAuth;

    let _activeLoadedUid = null;

    onAuthStateChanged(auth, async (user) => {
        authInitialized = true;

        if (user) {
            // Guard against redundant re-initialization for the same already-loaded user
            if (_activeLoadedUid === user.uid && currentAuthUser?.uid === user.uid) {
                return;
            }
            _activeLoadedUid = user.uid;

            // User is signed in
            currentAuthUser = user;
            console.log('User signed in:', user.email);

            // Fetch user profile from Firestore
            await fetchUserProfile(user.uid);

            // Block individual teamleden from logging in
            if (!isAuthorizedRole(state.currentUser.rol)) {
                console.warn('Access denied for role:', state.currentUser.rol);
                pendingLoginError = 'Individuele teamleden kunnen niet meer inloggen. Alleen admins, teamleiders en planners hebben toegang.';
                _activeLoadedUid = null;
                currentAuthUser = null;
                currentUserProfile = null;
                await signOut(auth);
                return;
            }

            console.log('Loading team data for teamId:', state.teamId);

            // Load team data from Firestore
            await loadTeamDataFromFirestore();

            // Subscribe to realtime updates
            subscribeToTeamData();

            // Hide login modal
            hideLoginModal();

            // Update UI with user info
            updateUserIndicator();

            // Update tab visibility based on role
            updateTabVisibility();

            // Render save states from Firestore
            renderSavedStatesFirestore();

            // Load user management data (only for admins)
            if (isUserAdmin()) {
                loadTeamsDropdown();
                loadSchooljaren();
                loadTeamsList();
                loadUsersList();

                // Setup team switcher for admins
                setupTeamSwitcher();
            }

            // Reset view states for new user session
            klassenState.geselecteerdLeerjaar = null;
            klassenState.geselecteerdeKlas = null;
            klassenState.geselecteerdVak = 'alle';
            state.geselecteerdeDocent = null; // Verdeling tab
            clearBrushMode();
            closeQuickAssignPopover();

            // Render everything
            renderAll();
        } else {
            // User is signed out
            _activeLoadedUid = null;
            currentAuthUser = null;
            currentUserProfile = null;
            if (window.saveTimeout) {
                clearTimeout(window.saveTimeout);
                window.saveTimeout = null;
            }
            if (teamDataUnsubscribe) {
                teamDataUnsubscribe();
                teamDataUnsubscribe = null;
            }
            console.log('User signed out');

            // Show login modal
            showLoginModal();
        }
    });
}

// Fetch user profile from Firestore
async function fetchUserProfile(userId) {
    try {
        const { doc, getDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const userDoc = await getDoc(doc(db, 'users', userId));

        if (userDoc.exists()) {
            currentUserProfile = userDoc.data();

            // Update state with user info
            state.currentUser = {
                id: userId,
                naam: currentUserProfile.afkorting || currentUserProfile.naam || '',
                rol: currentUserProfile.rol || 'teamlid',
                teamId: currentUserProfile.teamId || 'default-team'
            };

            // For admins, check if they had a different team selected (persisted in localStorage)
            const savedAdminTeam = localStorage.getItem('adminSelectedTeam');
            if (currentUserProfile.rol === 'admin' && savedAdminTeam) {
                state.teamId = savedAdminTeam;
                console.log('Admin restored to previously selected team:', savedAdminTeam);
            } else {
                state.teamId = currentUserProfile.teamId || 'default-team';
            }

            // Update lastSeen timestamp
            try {
                const { updateDoc } = window.firebaseFunctions;
                await updateDoc(doc(db, 'users', userId), {
                    lastSeen: new Date().toISOString()
                });
            } catch (e) {
                console.warn('Could not update lastSeen:', e);
            }

            console.log('User profile loaded:', currentUserProfile);
        } else {
            console.warn('No user profile found in Firestore');
            // Create a basic profile for new users
            currentUserProfile = {
                email: currentAuthUser.email,
                naam: currentAuthUser.email.split('@')[0],
                afkorting: '',
                rol: 'teamlid',
                teamId: 'default-team'
            };
            state.currentUser = {
                id: userId,
                naam: currentUserProfile.naam,
                rol: 'teamlid',
                teamId: 'default-team'
            };
        }
    } catch (error) {
        console.error('Error fetching user profile:', error);
    }
}

// Show login modal
function showLoginModal() {
    const modal = document.getElementById('login-modal');
    const appContainer = document.querySelector('.app-container');

    if (modal) {
        modal.style.display = 'flex';
        const errorEl = document.getElementById('login-error');
        if (errorEl) {
            if (pendingLoginError) {
                errorEl.textContent = pendingLoginError;
                errorEl.style.display = 'block';
                pendingLoginError = null;
            }
        }
        // Focus on first input
        setTimeout(() => {
            const firstInput = modal.querySelector('input');
            if (firstInput) firstInput.focus();
        }, 100);
    }

    // Make app container inert (prevents tab navigation behind modal)
    if (appContainer) {
        appContainer.setAttribute('inert', '');
        appContainer.setAttribute('aria-hidden', 'true');
    }

    // Hide role selection modal since we get role from database now
    const roleModal = document.getElementById('role-selection-modal');
    if (roleModal) {
        roleModal.style.display = 'none';
    }
}

// Hide login modal
function hideLoginModal() {
    const modal = document.getElementById('login-modal');
    const appContainer = document.querySelector('.app-container');

    if (modal) {
        modal.style.display = 'none';
    }

    // Remove inert from app container
    if (appContainer) {
        appContainer.removeAttribute('inert');
        appContainer.removeAttribute('aria-hidden');
    }
}

// Handle login form submission
async function handleLogin(event) {
    event.preventDefault();

    const afkorting = document.getElementById('login-afkorting').value.trim().toLowerCase();
    const password = document.getElementById('login-password').value;
    const errorEl = document.getElementById('login-error');
    const submitBtn = document.getElementById('login-submit-btn');
    const btnText = submitBtn.querySelector('.login-btn-text');
    const btnLoading = submitBtn.querySelector('.login-btn-loading');

    // Create internal email from afkorting
    const email = `${afkorting}@werkverdelings.app`;

    // Show loading state
    btnText.style.display = 'none';
    btnLoading.style.display = 'inline';
    submitBtn.disabled = true;
    errorEl.style.display = 'none';

    try {
        const { signInWithEmailAndPassword } = window.firebaseFunctions;
        const auth = window.firebaseAuth;

        await signInWithEmailAndPassword(auth, email, password);
        // onAuthStateChanged will handle the rest

    } catch (error) {
        console.error('Login error:', error);

        // Show user-friendly error message
        let message = 'Er ging iets mis bij het inloggen.';
        switch (error.code) {
            case 'auth/invalid-credential':
            case 'auth/wrong-password':
            case 'auth/user-not-found':
                message = 'Onjuiste afkorting of wachtwoord.';
                break;
            case 'auth/too-many-requests':
                message = 'Te veel inlogpogingen. Probeer later opnieuw.';
                break;
            case 'auth/network-request-failed':
                message = 'Geen internetverbinding.';
                break;
        }

        errorEl.textContent = message;
        errorEl.style.display = 'block';
    } finally {
        // Reset button state
        btnText.style.display = 'inline';
        btnLoading.style.display = 'none';
        submitBtn.disabled = false;
    }
}

// Handle logout
async function handleLogout() {
    try {
        const { signOut } = window.firebaseFunctions;
        const auth = window.firebaseAuth;

        // Unsubscribe from team data listener before signing out
        if (teamDataUnsubscribe) {
            teamDataUnsubscribe();
            teamDataUnsubscribe = null;
        }

        await signOut(auth);
        // onAuthStateChanged will handle the rest

    } catch (error) {
        console.error('Logout error:', error);
        alert('Er ging iets mis bij het uitloggen.');
    }
}

// Show forgot password modal
function showForgotPassword(event) {
    event.preventDefault();
    document.getElementById('login-modal').style.display = 'none';
    document.getElementById('forgot-password-modal').style.display = 'flex';

    // Pre-fill email if already entered
    const loginEmail = document.getElementById('login-email').value;
    if (loginEmail) {
        document.getElementById('reset-email').value = loginEmail;
    }
}

// Close forgot password modal
function closeForgotPasswordModal() {
    document.getElementById('forgot-password-modal').style.display = 'none';
    document.getElementById('login-modal').style.display = 'flex';
}

// Handle forgot password form
async function handleForgotPassword(event) {
    event.preventDefault();

    const email = document.getElementById('reset-email').value.trim();
    const messageEl = document.getElementById('reset-message');

    try {
        const { sendPasswordResetEmail } = window.firebaseFunctions;
        const auth = window.firebaseAuth;

        await sendPasswordResetEmail(auth, email);

        messageEl.className = 'login-message success';
        messageEl.textContent = 'Reset link verstuurd! Check je e-mail.';
        messageEl.style.display = 'block';

    } catch (error) {
        console.error('Password reset error:', error);

        messageEl.className = 'login-message error';
        messageEl.textContent = 'E-mailadres niet gevonden.';
        messageEl.style.display = 'block';
    }
}

// Build compact Schooljaar switcher HTML for the top navigation bar
function buildSchooljaarSwitcherHtml() {
    if (!state.teamId || state.teamId === 'all-teams') return '';

    const years = (state.teamSchooljaren && state.teamSchooljaren.length > 0)
        ? state.teamSchooljaren
        : (state.schooljaarId ? [state.schooljaarId] : []);

    const optionsHtml = years.length > 0
        ? years.map(sj => `<option value="${escapeHtml(sj)}" ${sj === state.schooljaarId ? 'selected' : ''}>'${escapeHtml(sj)}</option>`).join('')
        : '<option value="" selected>Geen jaar</option>';

    return `
        <div class="nav-schooljaar-switcher" id="nav-schooljaar-switcher" title="Actief schooljaar binnen dit team (klik om te wisselen of een nieuw schooljaar te starten)">
            <span class="nav-sj-icon">📅</span>
            <select id="active-schooljaar-select" class="nav-schooljaar-select" onchange="handleSchooljaarSelectChange(this.value)">
                ${optionsHtml}
                <option disabled>──────────</option>
                <option value="__NEW__">➕ Nieuw schooljaar...</option>
            </select>
        </div>
    `;
}

function updateSchooljaarSwitcher() {
    const existing = document.getElementById('nav-schooljaar-switcher');
    const indicator = document.querySelector('.user-indicator');
    if (!indicator) return;
    const html = buildSchooljaarSwitcherHtml();
    if (!html) {
        if (existing) existing.remove();
        return;
    }
    if (existing) {
        const temp = document.createElement('div');
        temp.innerHTML = html.trim();
        if (temp.firstElementChild) existing.replaceWith(temp.firstElementChild);
    } else {
        indicator.insertAdjacentHTML('afterbegin', html);
    }
}

// Update user indicator in navigation
function updateUserIndicator() {
    // Remove existing indicator if present
    const existingIndicator = document.querySelector('.user-indicator');
    if (existingIndicator) {
        existingIndicator.remove();
    }

    if (!currentUserProfile) return;

    // Create user indicator
    const navTabs = document.querySelector('.nav-tabs');
    if (!navTabs) return;

    const indicator = document.createElement('div');
    indicator.className = 'user-indicator';

    const displayName = currentUserProfile.afkorting || currentUserProfile.naam || currentAuthUser.email;
    const actualRole = currentUserProfile.rol;

    // Role icon only (no text label)
    const roleIcon = actualRole === 'admin' ? '👑' :
        (actualRole === 'teamleider' || actualRole === 'onderwijsplanner') ? '📢' : '';

    // Role-based styling class
    const roleClass = actualRole === 'admin' ? 'role-admin' :
        (actualRole === 'teamleider' || actualRole === 'onderwijsplanner') ? 'role-leader' : 'role-member';

    indicator.innerHTML = `
        ${buildSchooljaarSwitcherHtml()}
        <span class="user-badge ${roleClass}">
            <span class="user-name">${escapeHtml(displayName)}</span>
            ${roleIcon ? `<span class="user-role-icon">${roleIcon}</span>` : ''}
        </span>
        <button class="btn-logout-small" onclick="handleLogout()" title="Uitloggen">⏻</button>
    `;

    navTabs.appendChild(indicator);
}

// Handle dropdown selection in the top Schooljaar switcher
function handleSchooljaarSelectChange(val) {
    if (val === '__NEW__') {
        const sel = document.getElementById('active-schooljaar-select');
        if (sel && state.schooljaarId) sel.value = state.schooljaarId;
        openNewTeamYearModal(state.teamId);
        return;
    }
    if (val && val !== state.schooljaarId) {
        switchActiveSchooljaar(val);
    }
}
window.handleSchooljaarSelectChange = handleSchooljaarSelectChange;

// Switch active schooljaar within the current team
async function switchActiveSchooljaar(newSchooljaarId) {
    if (!newSchooljaarId || !state.teamId || state.teamId === 'default-team') return;

    // Flush any pending unsaved changes to the OLD schooljaar before switching
    if (window.saveTimeout) {
        clearTimeout(window.saveTimeout);
        window.saveTimeout = null;
        try {
            await saveTeamDataToFirestore();
        } catch (e) {
            console.error('Flush before schooljaar switch failed:', e);
        }
    }

    // Reset transient UI state
    assignmentUndoStack = [];
    klassenState.geselecteerdLeerjaar = null;
    klassenState.geselecteerdeKlas = null;
    klassenState.geselecteerdVak = 'alle';
    state.geselecteerdeDocent = null;
    if (typeof urenbonnetjeState !== 'undefined') {
        urenbonnetjeState.docentId = null;
        urenbonnetjeState.activePeriodeKey = null;
    }
    clearBrushMode();
    closeQuickAssignPopover();

    // Load the target schooljaar from Firestore
    const loaded = await loadTeamDataFromFirestore(newSchooljaarId);
    if (!loaded) {
        showToast('Kon schooljaar niet laden');
        return;
    }

    // Persist activeSchooljaarId on root team doc so team remembers the active year
    try {
        const { doc, setDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;
        await setDoc(doc(db, 'teams', state.teamId), {
            activeSchooljaarId: newSchooljaarId
        }, { merge: true });
    } catch (e) {
        console.warn('Could not update activeSchooljaarId on root team:', e);
    }

    // Re-subscribe realtime listener to the newly active schooljaar doc
    subscribeToTeamData();

    // Refresh entire UI
    updateUserIndicator();
    renderAll();
    showToast(`📅 Gewisseld naar schooljaar '${newSchooljaarId}`);
}
window.switchActiveSchooljaar = switchActiveSchooljaar;

// ---- START NEW SCHOOLJAAR WITHIN TEAM MODAL ----

let _ntyModalCache = {
    teamId: null,
    rootData: null,
    existingYearsMap: new Map(), // sjId -> raw year data
    allSchooljaren: []
};

async function openNewTeamYearModal(teamId = null) {
    const targetTeamId = teamId || state.teamId;
    if (!targetTeamId || targetTeamId === 'default-team' || targetTeamId === 'all-teams') {
        alert('Selecteer eerst een specifiek team.');
        return;
    }

    try {
        const { collection, doc, getDoc, getDocs } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const [teamSnap, sjCatalog] = await Promise.all([
            getDoc(doc(db, 'teams', targetTeamId)),
            fetchGlobalSchooljarenCatalog()
        ]);

        if (!teamSnap.exists()) {
            alert('Team niet gevonden in Firestore.');
            return;
        }

        const rootData = teamSnap.data();
        const legacySj = rootData.schooljaarId || rootData.schooljaar || '';
        const existingYearsMap = new Map();

        // Load existing year docs from subcollection
        try {
            const jarenSnap = await getDocs(collection(db, 'teams', targetTeamId, 'jaren'));
            jarenSnap.forEach(d => existingYearsMap.set(d.id, d.data()));
        } catch (e) {
            console.warn('Could not list existing years in subcollection:', e.code || e.message);
        }

        // Ensure legacy root year is available as a copy source if not already in /jaren/
        if (legacySj && !existingYearsMap.has(legacySj)) {
            existingYearsMap.set(legacySj, rootData);
        }

        // If this is the currently open team, use live in-memory state for the active year so unsaved edits are reflected
        if (targetTeamId === state.teamId && state.schooljaarId) {
            existingYearsMap.set(state.schooljaarId, {
                leerjaren: state.leerjaren,
                vakken: state.vakken,
                docenten: state.docenten,
                taken: state.taken,
                toewijzingen: state.toewijzingen,
                docentTaken: state.docentTaken,
                basisweken: state.basisweken,
                wekenPerPeriode: state.wekenPerPeriode
            });
        }

        _ntyModalCache = {
            teamId: targetTeamId,
            rootData,
            existingYearsMap,
            allSchooljaren: sjCatalog
        };

        document.getElementById('nty-team-id').value = targetTeamId;
        document.getElementById('nty-team-name').textContent = rootData.naam || targetTeamId;

        // Populate target schooljaar dropdown (only global schooljaren NOT yet in this team)
        const targetSelect = document.getElementById('nty-target-schooljaar');
        const targetHint = document.getElementById('nty-target-hint');
        const submitBtn = document.getElementById('nty-submit-btn');
        const availableNewYears = sjCatalog.filter(sj => !existingYearsMap.has(sj.id));

        if (availableNewYears.length === 0) {
            targetSelect.innerHTML = '<option value="">Geen nieuwe schooljaren beschikbaar</option>';
            targetSelect.disabled = true;
            if (submitBtn) submitBtn.disabled = true;
            if (targetHint) {
                targetHint.innerHTML = isUserAdmin()
                    ? 'Alle aangemaakte schooljaren bestaan al in dit team. Maak eerst een nieuw schooljaar aan onder <strong>Admin → Schooljaren</strong>.'
                    : 'Alle beschikbare schooljaren bestaan al in dit team. Vraag de admin om een nieuw schooljaar aan te maken.';
            }
        } else {
            targetSelect.disabled = false;
            if (submitBtn) submitBtn.disabled = false;
            targetSelect.innerHTML = (availableNewYears.length > 1 ? '<option value="">-- Kies nieuw schooljaar --</option>' : '') +
                availableNewYears.map(sj => {
                    const bw = sj.basisweken || {};
                    const wp = sj.wekenPerPeriode || {};
                    return `<option value="${escapeHtml(sj.id)}">'${escapeHtml(sj.naam || sj.id)} (basis ${bw[1] || 8}/${bw[2] || 8}/${bw[3] || 8}/${bw[4] || 8}w • periode ${wp[1] || 10}/${wp[2] || 10}/${wp[3] || 10}/${wp[4] || 10}w)</option>`;
                }).join('');
            if (targetHint) {
                targetHint.textContent = 'De basis- en periodeweken worden automatisch overgenomen uit het gekozen schooljaar.';
            }
        }

        // Populate source schooljaar dropdown (existing years in this team, newest first)
        const sourceSelect = document.getElementById('nty-source-schooljaar');
        const existingIds = Array.from(existingYearsMap.keys()).sort((a, b) => b.localeCompare(a));
        const defaultSource = (targetTeamId === state.teamId && state.schooljaarId && existingYearsMap.has(state.schooljaarId))
            ? state.schooljaarId
            : (existingIds[0] || '');

        sourceSelect.innerHTML = '<option value="">-- Leeg beginnen (niets overnemen) --</option>' +
            existingIds.map(sjId => `<option value="${escapeHtml(sjId)}" ${sjId === defaultSource ? 'selected' : ''}>'${escapeHtml(sjId)}${sjId === state.schooljaarId && targetTeamId === state.teamId ? ' (huidig)' : ''}</option>`).join('');

        // Default all 3 copy checkboxes to checked
        document.getElementById('nty-copy-curriculum').checked = true;
        document.getElementById('nty-copy-docenten').checked = true;
        document.getElementById('nty-copy-taken').checked = true;

        onNewTeamYearSourceChange();
        document.getElementById('new-team-year-modal').style.display = 'flex';
    } catch (error) {
        console.error('Error opening new team year modal:', error);
        alert('Fout bij openen: ' + error.message);
    }
}
window.openNewTeamYearModal = openNewTeamYearModal;

function onNewTeamYearSourceChange() {
    const sourceSj = document.getElementById('nty-source-schooljaar')?.value || '';
    const optionsBox = document.getElementById('nty-copy-options');
    if (!optionsBox) return;

    if (!sourceSj) {
        optionsBox.style.display = 'none';
        return;
    }

    optionsBox.style.display = 'flex';
    const srcData = _ntyModalCache.existingYearsMap.get(sourceSj) || {};
    const ljCount = (srcData.leerjaren || []).length;
    const vakCount = (srcData.vakken || []).length;
    const docCount = (srcData.docenten || []).length;
    const taakCount = (srcData.taken || []).length;

    const curBadge = document.getElementById('nty-count-curriculum');
    const docBadge = document.getElementById('nty-count-docenten');
    const taakBadge = document.getElementById('nty-count-taken');

    if (curBadge) curBadge.textContent = `${ljCount} leerjaren • ${vakCount} lessen`;
    if (docBadge) docBadge.textContent = `${docCount} teamleden`;
    if (taakBadge) taakBadge.textContent = `${taakCount} taken`;
}
window.onNewTeamYearSourceChange = onNewTeamYearSourceChange;

function closeNewTeamYearModal() {
    const modal = document.getElementById('new-team-year-modal');
    if (modal) modal.style.display = 'none';
}
window.closeNewTeamYearModal = closeNewTeamYearModal;

// Helper: recalculate urenPerPeriode for evenly-spread tasks when copying into a year with different period weeks
function cloneTakenForNewSchooljaar(sourceTaken, newWekenPerPeriode) {
    const wp = newWekenPerPeriode || { 1: 10, 2: 10, 3: 10, 4: 10 };
    const totalWeken = (wp[1] || 0) + (wp[2] || 0) + (wp[3] || 0) + (wp[4] || 0);
    return JSON.parse(JSON.stringify(sourceTaken || [])).map(taak => {
        if (taak.verdeling === 'gelijk' && totalWeken > 0) {
            const totaal = parseFloat(taak.totaalUren) || Object.values(taak.urenPerPeriode || {}).reduce((a, b) => a + b, 0);
            const perWeek = totaal / totalWeken;
            taak.urenPerPeriode = {
                1: perWeek * (wp[1] || 0),
                2: perWeek * (wp[2] || 0),
                3: perWeek * (wp[3] || 0),
                4: perWeek * (wp[4] || 0)
            };
        }
        return taak;
    });
}

async function executeStartNewTeamSchooljaar() {
    const teamId = document.getElementById('nty-team-id')?.value;
    const targetSj = document.getElementById('nty-target-schooljaar')?.value;
    const sourceSj = document.getElementById('nty-source-schooljaar')?.value || '';
    const copyCurriculum = !!document.getElementById('nty-copy-curriculum')?.checked;
    const copyDocenten = !!document.getElementById('nty-copy-docenten')?.checked;
    const copyTaken = !!document.getElementById('nty-copy-taken')?.checked;

    if (!teamId || !targetSj) {
        alert('Selecteer eerst een nieuw doelschooljaar.');
        return;
    }

    if (_ntyModalCache.existingYearsMap.has(targetSj)) {
        alert(`Schooljaar '${targetSj} bestaat al binnen dit team.`);
        return;
    }

    try {
        const { doc, getDoc, setDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        // Flush any pending unsaved changes in current year first
        if (teamId === state.teamId && window.saveTimeout) {
            clearTimeout(window.saveTimeout);
            window.saveTimeout = null;
            await saveTeamDataToFirestore();
        }

        // Load week settings for the NEW schooljaar
        const targetWeeks = await loadSchooljaarWeekSettings(targetSj);

        let newLeerjaren = [];
        let newVakken = [];
        let newDocenten = [];
        let newTaken = [];

        if (sourceSj) {
            const srcData = _ntyModalCache.existingYearsMap.get(sourceSj) || {};

            // Ensure legacy source year is safely preserved in /jaren/{sourceSj} too
            try {
                const srcSubRef = doc(db, 'teams', teamId, 'jaren', sourceSj);
                const srcSubSnap = await getDoc(srcSubRef);
                if (!srcSubSnap.exists()) {
                    const srcWeeks = await loadSchooljaarWeekSettings(sourceSj, srcData);
                    await setDoc(srcSubRef, {
                        schooljaarId: sourceSj,
                        leerjaren: srcData.leerjaren || [],
                        vakken: srcData.vakken || [],
                        docenten: (srcData.docenten || []).map(normalizeDocent),
                        toewijzingen: srcData.toewijzingen || [],
                        taken: srcData.taken || [],
                        docentTaken: srcData.docentTaken || [],
                        basisweken: srcWeeks.basisweken,
                        wekenPerPeriode: srcWeeks.wekenPerPeriode,
                        migratedFromRoot: true,
                        lastModified: new Date().toISOString(),
                        lastModifiedBy: currentAuthUser?.uid || ''
                    });
                }
            } catch (e) {
                if (e.code === 'permission-denied') {
                    alert('Opslaan geweigerd door Firebase Rules.\n\nPubliceer eerst het bijgewerkte bestand firestore.rules (met de nieuwe /jaren/-regel) in Firebase Console → Firestore Database → Rules.');
                    return;
                }
                throw e;
            }

            if (copyCurriculum) {
                newLeerjaren = JSON.parse(JSON.stringify(srcData.leerjaren || []));
                newVakken = JSON.parse(JSON.stringify(srcData.vakken || []));
            }
            if (copyDocenten) {
                newDocenten = JSON.parse(JSON.stringify(srcData.docenten || [])).map(normalizeDocent);
            }
            if (copyTaken) {
                newTaken = cloneTakenForNewSchooljaar(srcData.taken || [], targetWeeks.wekenPerPeriode);
            }
        }

        // Clean slate: NEVER copy lesson or task assignments to teamleden!
        const newYearPayload = {
            schooljaarId: targetSj,
            leerjaren: newLeerjaren,
            vakken: newVakken,
            docenten: newDocenten,
            taken: newTaken,
            toewijzingen: [],
            docentTaken: [],
            basisweken: targetWeeks.basisweken,
            wekenPerPeriode: targetWeeks.wekenPerPeriode,
            copiedFromSchooljaar: sourceSj || null,
            createdAt: new Date().toISOString(),
            lastModified: new Date().toISOString(),
            lastModifiedBy: currentAuthUser?.uid || ''
        };

        await setDoc(doc(db, 'teams', teamId, 'jaren', targetSj), newYearPayload);
        _jarenSubcollectionAvailable = true;

        // Update teamSchooljaren metadata & activeSchooljaarId on root team doc
        const updatedYears = Array.from(new Set([..._ntyModalCache.existingYearsMap.keys(), targetSj]))
            .sort((a, b) => b.localeCompare(a));

        await setDoc(doc(db, 'teams', teamId), {
            activeSchooljaarId: targetSj,
            teamSchooljaren: updatedYears
        }, { merge: true });

        closeNewTeamYearModal();

        // Refresh Admin teams list if admin
        if (isUserAdmin()) {
            loadTeamsList();
        }

        // If this is the currently active team, switch straight into the new schooljaar!
        if (teamId === state.teamId) {
            await switchActiveSchooljaar(targetSj);
            showToast(`🚀 Schooljaar '${targetSj} gestart met een schone lei!`);
        } else {
            showToast(`✓ Schooljaar '${targetSj} toegevoegd aan team ${_ntyModalCache.rootData?.naam || teamId}`);
        }
    } catch (error) {
        console.error('Error starting new team schooljaar:', error);
        if (error.code === 'permission-denied') {
            alert('Opslaan geweigerd door Firebase Rules.\n\nPubliceer eerst het bijgewerkte bestand firestore.rules in Firebase Console → Firestore Database → Rules.');
        } else {
            alert('Fout bij aanmaken van het schooljaar: ' + error.message);
        }
    }
}
window.executeStartNewTeamSchooljaar = executeStartNewTeamSchooljaar;

// ============================================
// FIRESTORE DATABASE
// ============================================

// Load global schooljaren catalog from Firestore
async function fetchGlobalSchooljarenCatalog() {
    try {
        const { collection, getDocs } = window.firebaseFunctions;
        const db = window.firebaseDb;
        const snap = await getDocs(collection(db, 'schooljaren'));
        const list = [];
        snap.forEach(d => list.push({ id: d.id, ...d.data() }));
        list.sort((a, b) => (b.naam || b.id).localeCompare(a.naam || a.id));
        state.allSchooljaren = list;
        return list;
    } catch (e) {
        console.warn('Could not fetch global schooljaren catalog:', e);
        return state.allSchooljaren || [];
    }
}

// Helper: load a specific schooljaar's week settings from global schooljaren collection
async function loadSchooljaarWeekSettings(schooljaarId, fallbackData = null) {
    const defaultBasis = fallbackData?.basisweken || { 1: 8, 2: 8, 3: 8, 4: 8 };
    const defaultPeriode = fallbackData?.wekenPerPeriode || { 1: 10, 2: 10, 3: 10, 4: 10 };
    if (!schooljaarId) {
        return { basisweken: defaultBasis, wekenPerPeriode: defaultPeriode };
    }
    try {
        const { doc, getDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;
        const sjDoc = await getDoc(doc(db, 'schooljaren', schooljaarId));
        if (sjDoc.exists()) {
            const sjData = sjDoc.data();
            return {
                basisweken: sjData.basisweken || defaultBasis,
                wekenPerPeriode: sjData.wekenPerPeriode || defaultPeriode
            };
        }
    } catch (e) {
        console.warn('Error loading schooljaar week settings:', e);
    }
    return { basisweken: defaultBasis, wekenPerPeriode: defaultPeriode };
}

// Helper: read raw year data for a given teamId & schooljaarId (subcollection first, legacy root fallback)
async function fetchTeamYearDataFromFirestore(teamId, schooljaarId, cachedRootData = null) {
    const { doc, getDoc } = window.firebaseFunctions;
    const db = window.firebaseDb;

    let rootData = cachedRootData;
    if (!rootData) {
        const rootSnap = await getDoc(doc(db, 'teams', teamId));
        rootData = rootSnap.exists() ? rootSnap.data() : null;
    }

    if (schooljaarId) {
        try {
            const jaarSnap = await getDoc(doc(db, 'teams', teamId, 'jaren', schooljaarId));
            if (jaarSnap.exists()) {
                return { source: 'subcollection', data: jaarSnap.data(), rootData };
            }
        } catch (e) {
            console.warn('Subcollection read unavailable, falling back to root doc:', e.code || e.message);
        }
    }

    const legacySj = rootData ? (rootData.schooljaarId || rootData.schooljaar || '') : '';
    if (rootData && (!schooljaarId || schooljaarId === legacySj)) {
        return { source: 'legacy-root', data: rootData, rootData };
    }

    return { source: 'empty', data: null, rootData };
}

// Track whether Firestore /teams/{teamId}/jaren subcollection is permitted by active rules
let _jarenSubcollectionAvailable = true;
let _firestoreSaveInFlight = false;
let _lastPermissionToastAt = 0;

// Helper: check if state.teamId is a real Firestore team document
function isPersistableFirestoreTeam(teamId) {
    return !!(teamId && teamId !== 'default-team' && teamId !== 'all-teams');
}

// Load team data from Firestore (supports multiple schooljaren per team via teams/{teamId}/jaren/{sjId})
async function loadTeamDataFromFirestore(requestedSchooljaarId = null) {
    if (!isPersistableFirestoreTeam(state.teamId)) {
        console.log('No team ID set, using localStorage');
        return false;
    }

    try {
        const { collection, doc, getDoc, getDocs } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const teamDoc = await getDoc(doc(db, 'teams', state.teamId));
        if (!teamDoc.exists()) {
            console.log('No team data found, initializing empty');
            return false;
        }

        const rootData = teamDoc.data();
        state.teamNaam = rootData.naam || state.teamId;
        const legacySj = rootData.schooljaarId || rootData.schooljaar || '';
        state.rootLegacySchooljaarId = legacySj;

        // Discover all schooljaren stored in subcollection teams/{teamId}/jaren + legacy root year
        const jarenSet = new Set();
        const subDocsMap = new Map();
        try {
            const jarenSnap = await getDocs(collection(db, 'teams', state.teamId, 'jaren'));
            _jarenSubcollectionAvailable = true;
            jarenSnap.forEach(d => {
                jarenSet.add(d.id);
                subDocsMap.set(d.id, d.data());
            });
        } catch (e) {
            if (e.code === 'permission-denied') {
                _jarenSubcollectionAvailable = false;
            }
            console.warn('Could not list teams/{teamId}/jaren (check firestore.rules):', e.code || e.message);
            if (Array.isArray(rootData.teamSchooljaren)) {
                rootData.teamSchooljaren.forEach(id => { if (id) jarenSet.add(id); });
            }
        }
        if (legacySj) jarenSet.add(legacySj);

        const sortedTeamJaren = Array.from(jarenSet).sort((a, b) => b.localeCompare(a));
        state.teamSchooljaren = sortedTeamJaren;

        // Also refresh global schooljaren catalog in background/parallel
        await fetchGlobalSchooljarenCatalog();

        // Pick active schooljaarId
        const savedSelection = localStorage.getItem(`selectedSchooljaar_${state.teamId}`);
        let chosenSj = requestedSchooljaarId || '';
        if (!chosenSj && savedSelection && jarenSet.has(savedSelection)) {
            chosenSj = savedSelection;
        }
        if (!chosenSj) {
            chosenSj = (rootData.activeSchooljaarId && jarenSet.has(rootData.activeSchooljaarId))
                ? rootData.activeSchooljaarId
                : (sortedTeamJaren[0] || legacySj || '');
        }
        state.schooljaarId = chosenSj;
        if (chosenSj) {
            localStorage.setItem(`selectedSchooljaar_${state.teamId}`, chosenSj);
        }

        // Load chosen year's data (from subcollection if present, else legacy root for legacySj)
        let yearData = null;
        if (chosenSj && subDocsMap.has(chosenSj)) {
            yearData = subDocsMap.get(chosenSj);
        } else if (!chosenSj || chosenSj === legacySj) {
            yearData = rootData;
        }

        state.leerjaren = yearData?.leerjaren || [];
        state.vakken = yearData?.vakken || [];
        state.docenten = (yearData?.docenten || []).map(normalizeDocent);
        state.toewijzingen = yearData?.toewijzingen || [];
        state.taken = yearData?.taken || [];
        state.docentTaken = yearData?.docentTaken || [];

        // Load week settings from global schooljaren collection
        const weeks = await loadSchooljaarWeekSettings(state.schooljaarId, yearData || rootData);
        state.basisweken = weeks.basisweken;
        state.wekenPerPeriode = weeks.wekenPerPeriode;

        invalidateStateIndex();
        console.log('Team data loaded from Firestore:', state.teamId, 'schooljaar:', state.schooljaarId, 'beschikbare jaren:', state.teamSchooljaren, 'docenten:', state.docenten.length);
        return true;
    } catch (error) {
        console.error('Error loading team data:', error);
        return false;
    }
}

// Save team data to Firestore (writes to active schooljaar document in teams/{teamId}/jaren/{schooljaarId})
async function saveTeamDataToFirestore() {
    // CRITICAL: Never call saveToLocalStorage() from inside saveTeamDataToFirestore()
    // because saveToLocalStorage() schedules another saveTeamDataToFirestore() timer (infinite loop!).
    if (!isPersistableFirestoreTeam(state.teamId) || !currentAuthUser) {
        flushLocalStorageSave();
        return;
    }

    if (_firestoreSaveInFlight) {
        return;
    }

    // TEAM ISOLATION CHECK: Only allow saving to user's own team unless admin
    const userTeamId = currentUserProfile?.teamId;
    if (!isUserAdmin() && userTeamId && userTeamId !== state.teamId) {
        console.error('BLOCKED: Attempted to save data to different team!',
            'User team:', userTeamId, 'Target team:', state.teamId);
        return;
    }

    const { doc, setDoc } = window.firebaseFunctions;
    const db = window.firebaseDb;

    const yearPayload = {
        schooljaarId: state.schooljaarId || '',
        leerjaren: state.leerjaren,
        vakken: state.vakken,
        docenten: state.docenten,
        toewijzingen: state.toewijzingen,
        basisweken: state.basisweken,
        wekenPerPeriode: state.wekenPerPeriode,
        taken: state.taken,
        docentTaken: state.docentTaken,
        lastModified: new Date().toISOString(),
        lastModifiedBy: currentAuthUser.uid
    };

    _firestoreSaveInFlight = true;
    try {
        // If subcollection is not yet permitted by Firestore rules and we are on the legacy root year, write directly to root doc
        if (state.schooljaarId && _jarenSubcollectionAvailable) {
            await setDoc(doc(db, 'teams', state.teamId, 'jaren', state.schooljaarId), yearPayload, { merge: true });
            // Keep legacy root doc synced only when editing the original single legacy year
            if (state.schooljaarId === state.rootLegacySchooljaarId) {
                await setDoc(doc(db, 'teams', state.teamId), {
                    ...yearPayload,
                    teamSchooljaren: state.teamSchooljaren
                }, { merge: true });
            }
            console.log('Team year data saved to Firestore:', state.teamId, state.schooljaarId);
        } else if (!state.schooljaarId || state.schooljaarId === state.rootLegacySchooljaarId) {
            await setDoc(doc(db, 'teams', state.teamId), yearPayload, { merge: true });
            console.log('Team data saved to Firestore (root):', state.teamId);
        } else {
            // New non-legacy year cannot be saved until /jaren rule is published
            const now = Date.now();
            if (now - _lastPermissionToastAt > 5000) {
                _lastPermissionToastAt = now;
                showToast('⚠️ Publiceer eerst het bijgewerkte firestore.rules in Firebase Console.');
            }
            flushLocalStorageSave();
        }
    } catch (error) {
        console.error('Error saving team data:', error);
        if (error.code === 'permission-denied' && state.schooljaarId) {
            _jarenSubcollectionAvailable = false;
            if (state.schooljaarId === state.rootLegacySchooljaarId) {
                try {
                    await setDoc(doc(db, 'teams', state.teamId), yearPayload, { merge: true });
                    console.warn('Saved to legacy root doc (publish updated firestore.rules to enable multi-year subcollection)');
                    return;
                } catch (e2) {
                    console.error('Root fallback save also failed:', e2);
                }
            } else {
                const now = Date.now();
                if (now - _lastPermissionToastAt > 5000) {
                    _lastPermissionToastAt = now;
                    showToast('⚠️ Opslaan geblokkeerd: publiceer eerst firestore.rules in Firebase Console.');
                }
            }
        }
        // Only write locally — NEVER reschedule Firestore save from catch!
        flushLocalStorageSave();
    } finally {
        _firestoreSaveInFlight = false;
    }
}

// Subscribe to realtime team/year data updates
let teamDataUnsubscribe = null;

function subscribeToTeamData() {
    if (!isPersistableFirestoreTeam(state.teamId)) return;

    // Unsubscribe from previous listener
    if (teamDataUnsubscribe) {
        teamDataUnsubscribe();
        teamDataUnsubscribe = null;
    }

    try {
        const { doc, onSnapshot } = window.firebaseFunctions;
        const db = window.firebaseDb;

        // Only subscribe to /jaren/{sjId} if rules allow subcollection access; else listen on root team doc
        const useSubdoc = !!(state.schooljaarId && _jarenSubcollectionAvailable);
        const targetDocRef = useSubdoc
            ? doc(db, 'teams', state.teamId, 'jaren', state.schooljaarId)
            : doc(db, 'teams', state.teamId);

        teamDataUnsubscribe = onSnapshot(targetDocRef, (docSnapshot) => {
            if (docSnapshot.exists()) {
                const data = docSnapshot.data();

                // Only update if data was changed by someone else
                if (data.lastModifiedBy && data.lastModifiedBy !== currentAuthUser?.uid) {
                    console.log('Team year data updated by another user');

                    state.leerjaren = data.leerjaren || [];
                    state.vakken = data.vakken || [];
                    state.docenten = (data.docenten || []).map(normalizeDocent);
                    state.toewijzingen = data.toewijzingen || [];
                    state.basisweken = data.basisweken || state.basisweken || { 1: 8, 2: 8, 3: 8, 4: 8 };
                    state.wekenPerPeriode = data.wekenPerPeriode || state.wekenPerPeriode || { 1: 10, 2: 10, 3: 10, 4: 10 };
                    state.taken = data.taken || [];
                    state.docentTaken = data.docentTaken || [];

                    // Re-render UI
                    renderAll();
                }
            }
        }, (error) => {
            if (error.code === 'permission-denied') {
                _jarenSubcollectionAvailable = false;
                if (teamDataUnsubscribe) {
                    teamDataUnsubscribe();
                    teamDataUnsubscribe = null;
                }
            }
            if (currentAuthUser) {
                console.warn('Error listening to team year data:', error.code || error.message);
            }
        });

        console.log('Subscribed to team year updates:', state.teamId, useSubdoc ? state.schooljaarId : '(root)');
    } catch (error) {
        console.error('Error subscribing to team data:', error);
    }
}

// Teamleden (docenten) are now stored directly inside teams/{teamId}.docenten,
// completely independent from Firebase Auth login accounts (admin/teamleider/planner).

// ============================================
// SAVE STATES (Firestore)
// ============================================

// Load save states from Firestore
async function loadSaveStatesFromFirestore() {
    if (!state.teamId || state.teamId === 'default-team') {
        return getSavedStates(); // Fall back to localStorage
    }

    try {
        const { collection, getDocs, query, where } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const q = query(
            collection(db, 'saveStates'),
            where('teamId', '==', state.teamId)
        );

        const snapshot = await getDocs(q);
        const saveStates = [];

        snapshot.forEach(doc => {
            saveStates.push({
                id: doc.id,
                ...doc.data()
            });
        });

        // Sort by timestamp, most recent first
        saveStates.sort((a, b) => {
            const dateA = new Date(a.timestamp || a.datum || 0);
            const dateB = new Date(b.timestamp || b.datum || 0);
            return dateB - dateA;
        });

        console.log('Loaded', saveStates.length, 'save states from Firestore');
        return saveStates;

    } catch (error) {
        console.error('Error loading save states:', error);
        return [];
    }
}

// Create a new save state in Firestore
async function createSaveStateFirestore(naam) {
    if (!state.teamId || state.teamId === 'default-team' || !currentAuthUser) {
        // Fall back to localStorage
        saveNamedState(naam);
        return;
    }

    try {
        const { collection, doc, setDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const saveStateId = 'save_' + Date.now();
        const timestamp = new Date().toISOString();

        const saveStateData = {
            naam: naam,
            teamId: state.teamId,
            schooljaarId: state.schooljaarId || '',
            timestamp: timestamp,
            createdBy: currentAuthUser.uid,
            createdByName: currentUserProfile?.afkorting || currentUserProfile?.naam || currentAuthUser.email,
            data: {
                leerjaren: state.leerjaren,
                vakken: state.vakken,
                docenten: state.docenten,
                toewijzingen: state.toewijzingen,
                basisweken: state.basisweken,
                wekenPerPeriode: state.wekenPerPeriode,
                taken: state.taken,
                docentTaken: state.docentTaken
            }
        };

        await setDoc(doc(db, 'saveStates', saveStateId), saveStateData);
        console.log('Save state created:', naam);

        // Refresh save states list
        await renderSavedStatesFirestore();

    } catch (error) {
        console.error('Error creating save state:', error);
        alert('Fout bij opslaan: ' + error.message);
    }
}

// Load a save state from Firestore
async function loadSaveStateFirestore(saveStateId) {
    try {
        const { doc, getDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const saveDoc = await getDoc(doc(db, 'saveStates', saveStateId));

        if (saveDoc.exists()) {
            const saveState = saveDoc.data();
            const data = saveState.data;

            // Load data into state
            state.leerjaren = data.leerjaren || [];
            state.vakken = data.vakken || [];
            state.docenten = (data.docenten || []).map(normalizeDocent);
            state.toewijzingen = data.toewijzingen || [];
            state.basisweken = data.basisweken || { 1: 8, 2: 8, 3: 8, 4: 8 };
            state.wekenPerPeriode = data.wekenPerPeriode || { 1: 10, 2: 10, 3: 10, 4: 10 };
            state.taken = data.taken || [];
            state.docentTaken = data.docentTaken || [];
            invalidateStateIndex();

            // Save to current team data
            await saveTeamDataToFirestore();

            // Re-render
            renderAll();

            alert(`State "${saveState.naam}" is geladen!`);
        }
    } catch (error) {
        console.error('Error loading save state:', error);
        alert('Fout bij laden: ' + error.message);
    }
}

// Delete a save state from Firestore
async function deleteSaveStateFirestore(saveStateId) {
    if (!confirm('Weet je zeker dat je deze state wilt verwijderen?')) {
        return;
    }

    try {
        const { doc, deleteDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        await deleteDoc(doc(db, 'saveStates', saveStateId));
        console.log('Save state deleted:', saveStateId);

        // Refresh list
        await renderSavedStatesFirestore();

    } catch (error) {
        console.error('Error deleting save state:', error);
        alert('Fout bij verwijderen: ' + error.message);
    }
}

// Render save states from Firestore
async function renderSavedStatesFirestore() {
    const container = document.getElementById('saved-states-list');
    if (!container) return;

    // Check if we should use Firestore
    if (!state.teamId || state.teamId === 'default-team' || !currentAuthUser) {
        renderSavedStates(); // Use localStorage version
        return;
    }

    // Don't show loading message to prevent flicker

    try {
        const saveStates = await loadSaveStatesFromFirestore();

        if (saveStates.length === 0) {
            container.innerHTML = '<p class="empty-state">Nog geen opgeslagen states</p>';
            return;
        }

        container.innerHTML = saveStates.map(state => {
            const timestamp = new Date(state.timestamp || state.datum);
            const dateStr = timestamp.toLocaleDateString('nl-NL', {
                day: '2-digit',
                month: '2-digit',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            });
            const createdBy = state.createdByName || 'Onbekend';

            return `
                <div class="saved-state-item">
                    <div class="saved-state-info">
                        <span class="saved-state-name">${escapeHtml(state.naam)}</span>
                        <span class="saved-state-meta">${dateStr} door ${escapeHtml(createdBy)}</span>
                    </div>
                    <div class="saved-state-actions">
                        <button class="btn btn-sm btn-ghost" onclick="loadSaveStateFirestore('${state.id}')" title="Laden">📂</button>
                        <button class="btn btn-sm btn-ghost btn-danger" onclick="deleteSaveStateFirestore('${state.id}')" title="Verwijderen">🗑️</button>
                    </div>
                </div>
            `;
        }).join('');

    } catch (error) {
        console.error('Error rendering save states:', error);
        container.innerHTML = '<p class="empty-state">Fout bij laden van states</p>';
    }
}

// Override save function to use Firestore when available
function smartSave() {
    if (state.teamId && state.teamId !== 'default-team' && currentAuthUser) {
        saveTeamDataToFirestore();
    } else {
        saveToLocalStorage();
    }
}

// ============================================
// USER MANAGEMENT
// ============================================

// Helper: build readable team label (disambiguates duplicate team names with their schooljaar)
function formatTeamSelectLabel(team, allTeams) {
    const baseName = team.naam || team.id;
    const sameNameCount = allTeams.filter(t => (t.naam || t.id).toLowerCase() === baseName.toLowerCase()).length;
    if (sameNameCount > 1) {
        const sj = team.activeSchooljaarId || team.schooljaarId || team.schooljaar || team.id;
        return `${baseName} ('${sj})`;
    }
    return baseName;
}

// Load teams for dropdown
async function loadTeamsDropdown() {
    const select = document.getElementById('new-user-team');
    if (!select) return;

    try {
        const { collection, getDocs } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const snapshot = await getDocs(collection(db, 'teams'));
        const allTeams = [];
        snapshot.forEach(d => allTeams.push({ id: d.id, ...d.data() }));
        allTeams.sort((a, b) => (a.naam || a.id).localeCompare(b.naam || b.id, 'nl'));

        select.innerHTML = '<option value="">-- Selecteer team --</option>';

        allTeams.forEach(team => {
            const option = document.createElement('option');
            option.value = team.id;
            option.textContent = formatTeamSelectLabel(team, allTeams);
            select.appendChild(option);
        });

    } catch (error) {
        console.error('Error loading teams:', error);
    }
}

// ============================================
//  SCHOOLJAREN MANAGEMENT
// ============================================

// Load schooljaren list
async function loadSchooljaren() {
    const container = document.getElementById('schooljaren-list');
    if (!container) return;

    try {
        const { collection, getDocs } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const snapshot = await getDocs(collection(db, 'schooljaren'));

        if (snapshot.empty) {
            container.innerHTML = '<p class="empty-state small">Nog geen schooljaren</p>';
            return;
        }

        const schooljaren = [];
        snapshot.forEach(doc => {
            schooljaren.push({ id: doc.id, ...doc.data() });
        });

        // Sort by naam (year)
        schooljaren.sort((a, b) => (a.naam || a.id).localeCompare(b.naam || b.id));

        container.innerHTML = schooljaren.map(sj => {
            const weken = sj.basisweken || {};
            const basisInfo = `B:${weken[1] || 8}/${weken[2] || 8}/${weken[3] || 8}/${weken[4] || 8}`;
            return `
                <div class="schooljaar-row">
                    <span class="schooljaar-naam">'${escapeHtml(sj.naam || sj.id)}</span>
                    <span class="schooljaar-weken">${basisInfo}</span>
                    <span class="team-actions">
                        <button class="btn-icon-small" onclick="editSchooljaar('${sj.id}')" title="Bewerken">✏️</button>
                        <button class="btn-icon-small btn-danger-icon" onclick="deleteSchooljaar('${sj.id}')" title="Verwijderen">🗑️</button>
                    </span>
                </div>
            `;
        }).join('');

        // Also update dropdowns
        await loadSchooljaarDropdowns();

    } catch (error) {
        console.error('Error loading schooljaren:', error);
        container.innerHTML = '<p class="empty-state small">Fout bij laden</p>';
    }
}

// Load schooljaar dropdowns
async function loadSchooljaarDropdowns() {
    try {
        const { collection, getDocs } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const snapshot = await getDocs(collection(db, 'schooljaren'));
        const schooljaren = [];
        snapshot.forEach(doc => {
            schooljaren.push({ id: doc.id, ...doc.data() });
        });
        schooljaren.sort((a, b) => (b.naam || b.id).localeCompare(a.naam || a.id)); // Newest first

        // Team creation dropdown
        const teamDropdown = document.getElementById('new-team-schooljaar');
        if (teamDropdown) {
            teamDropdown.innerHTML = '<option value="">Startjaar</option>' +
                schooljaren.map(sj => `<option value="${sj.id}">'${escapeHtml(sj.naam || sj.id)}</option>`).join('');
        }
    } catch (error) {
        console.error('Error loading schooljaar dropdowns:', error);
    }
}

// Create new schooljaar
async function createSchooljaar() {
    const naamInput = document.getElementById('new-schooljaar-naam');
    const naam = naamInput?.value.trim();

    if (!naam) {
        alert('Vul een schooljaar in (bijv. 26-27)');
        return;
    }

    // Read from inline input fields
    const basis1 = document.getElementById('sj-basis-1')?.value || '8';
    const basis2 = document.getElementById('sj-basis-2')?.value || '8';
    const basis3 = document.getElementById('sj-basis-3')?.value || '8';
    const basis4 = document.getElementById('sj-basis-4')?.value || '8';

    const periode1 = document.getElementById('sj-periode-1')?.value || '10';
    const periode2 = document.getElementById('sj-periode-2')?.value || '10';
    const periode3 = document.getElementById('sj-periode-3')?.value || '10';
    const periode4 = document.getElementById('sj-periode-4')?.value || '10';

    try {
        const { doc, setDoc, getDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        // Check if already exists
        const existingDoc = await getDoc(doc(db, 'schooljaren', naam));
        if (existingDoc.exists()) {
            alert(`Schooljaar "${naam}" bestaat al!`);
            return;
        }

        await setDoc(doc(db, 'schooljaren', naam), {
            naam: naam,
            basisweken: {
                1: parseInt(basis1) || 8,
                2: parseInt(basis2) || 8,
                3: parseInt(basis3) || 8,
                4: parseInt(basis4) || 8
            },
            wekenPerPeriode: {
                1: parseInt(periode1) || 10,
                2: parseInt(periode2) || 10,
                3: parseInt(periode3) || 10,
                4: parseInt(periode4) || 10
            },
            createdAt: new Date().toISOString()
        });

        // Clear and reset form
        naamInput.value = '';
        await loadSchooljaren();
        await fetchGlobalSchooljarenCatalog();
        alert(`Schooljaar "${naam}" is aangemaakt! Je kunt dit jaar nu binnen elk team starten via de schooljaar-kiezer (📅) bovenin.`);

    } catch (error) {
        console.error('Error creating schooljaar:', error);
        alert('Fout bij aanmaken: ' + error.message);
    }
}

// Edit schooljaar - open modal
async function editSchooljaar(schooljaarId) {
    try {
        const { doc, getDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const sjDoc = await getDoc(doc(db, 'schooljaren', schooljaarId));
        if (!sjDoc.exists()) {
            alert('Schooljaar niet gevonden');
            return;
        }

        const sj = sjDoc.data();
        const basisweken = sj.basisweken || { 1: 8, 2: 8, 3: 8, 4: 8 };
        const wekenPerPeriode = sj.wekenPerPeriode || { 1: 10, 2: 10, 3: 10, 4: 10 };

        // Populate modal
        document.getElementById('edit-schooljaar-id').value = schooljaarId;
        document.getElementById('edit-schooljaar-naam-display').textContent = `'${sj.naam || schooljaarId}`;
        document.getElementById('edit-sj-basis-1').value = basisweken[1];
        document.getElementById('edit-sj-basis-2').value = basisweken[2];
        document.getElementById('edit-sj-basis-3').value = basisweken[3];
        document.getElementById('edit-sj-basis-4').value = basisweken[4];
        document.getElementById('edit-sj-periode-1').value = wekenPerPeriode[1];
        document.getElementById('edit-sj-periode-2').value = wekenPerPeriode[2];
        document.getElementById('edit-sj-periode-3').value = wekenPerPeriode[3];
        document.getElementById('edit-sj-periode-4').value = wekenPerPeriode[4];

        // Show modal
        document.getElementById('edit-schooljaar-modal').style.display = 'flex';

    } catch (error) {
        console.error('Error loading schooljaar:', error);
        alert('Fout bij laden: ' + error.message);
    }
}

function closeEditSchooljaarModal() {
    document.getElementById('edit-schooljaar-modal').style.display = 'none';
}

async function saveEditSchooljaar() {
    try {
        const { doc, setDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const schooljaarId = document.getElementById('edit-schooljaar-id').value;

        const newBasisweken = {
            1: parseInt(document.getElementById('edit-sj-basis-1').value) || 8,
            2: parseInt(document.getElementById('edit-sj-basis-2').value) || 8,
            3: parseInt(document.getElementById('edit-sj-basis-3').value) || 8,
            4: parseInt(document.getElementById('edit-sj-basis-4').value) || 8
        };
        const newWekenPerPeriode = {
            1: parseInt(document.getElementById('edit-sj-periode-1').value) || 10,
            2: parseInt(document.getElementById('edit-sj-periode-2').value) || 10,
            3: parseInt(document.getElementById('edit-sj-periode-3').value) || 10,
            4: parseInt(document.getElementById('edit-sj-periode-4').value) || 10
        };

        await setDoc(doc(db, 'schooljaren', schooljaarId), {
            basisweken: newBasisweken,
            wekenPerPeriode: newWekenPerPeriode
        }, { merge: true });

        closeEditSchooljaarModal();
        await loadSchooljaren();

        // If this is the currently open schooljaar, immediately reflect new weeks
        if (state.schooljaarId === schooljaarId) {
            state.basisweken = newBasisweken;
            state.wekenPerPeriode = newWekenPerPeriode;
            invalidateStateIndex();
            renderAll();
        }

    } catch (error) {
        console.error('Error saving schooljaar:', error);
        alert('Fout bij opslaan: ' + error.message);
    }
}

// Delete schooljaar
async function deleteSchooljaar(schooljaarId) {
    try {
        const { collection, getDocs, doc, deleteDoc, query, where } = window.firebaseFunctions;
        const db = window.firebaseDb;

        // Check if any teams use this schooljaar (either root or subcollection)
        const teamsSnapshot = await getDocs(collection(db, 'teams'));
        let linkedTeams = 0;
        teamsSnapshot.forEach(teamDoc => {
            const td = teamDoc.data();
            const inList = Array.isArray(td.teamSchooljaren) && td.teamSchooljaren.includes(schooljaarId);
            if (td.schooljaarId === schooljaarId || td.activeSchooljaarId === schooljaarId || inList) {
                linkedTeams++;
            }
        });

        if (linkedTeams > 0) {
            alert(`Kan schooljaar niet verwijderen: er zijn nog ${linkedTeams} team(s) gekoppeld.`);
            return;
        }

        if (!confirm(`Weet je zeker dat je schooljaar "${schooljaarId}" wilt verwijderen?`)) {
            return;
        }

        await deleteDoc(doc(db, 'schooljaren', schooljaarId));
        await loadSchooljaren();
        alert('Schooljaar is verwijderd.');

    } catch (error) {
        console.error('Error deleting schooljaar:', error);
        alert('Fout bij verwijderen: ' + error.message);
    }
}


async function loadTeamsList() {
    const container = document.getElementById('teams-list');
    if (!container) return;

    try {
        const { collection, getDocs } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const [teamsSnapshot, usersSnapshot] = await Promise.all([
            getDocs(collection(db, 'teams')),
            getDocs(collection(db, 'users'))
        ]);

        if (teamsSnapshot.empty) {
            container.innerHTML = '<p class="empty-state small">Nog geen teams</p>';
            return;
        }

        // Build teams array and discover subcollection schooljaren per team
        const rawTeams = [];
        teamsSnapshot.forEach(d => rawTeams.push({ id: d.id, ...d.data() }));

        // Count login users per team for helpful tooltip
        const loginUsersByTeam = {};
        usersSnapshot.forEach(d => {
            const u = d.data();
            if (u.teamId) {
                if (!loginUsersByTeam[u.teamId]) loginUsersByTeam[u.teamId] = [];
                loginUsersByTeam[u.teamId].push(u.afkorting || u.naam || u.email || d.id);
            }
        });

        // Discover subcollection years for each team in parallel (best-effort)
        const teams = await Promise.all(rawTeams.map(async (team) => {
            const yearsSet = new Set();
            if (Array.isArray(team.teamSchooljaren)) {
                team.teamSchooljaren.forEach(y => { if (y) yearsSet.add(y); });
            }
            if (team.activeSchooljaarId) yearsSet.add(team.activeSchooljaarId);
            if (team.schooljaarId || team.schooljaar) yearsSet.add(team.schooljaarId || team.schooljaar);

            if (_jarenSubcollectionAvailable) {
                try {
                    const jarenSnap = await getDocs(collection(db, 'teams', team.id, 'jaren'));
                    jarenSnap.forEach(jd => yearsSet.add(jd.id));
                } catch (e) {
                    if (e.code === 'permission-denied') _jarenSubcollectionAvailable = false;
                }
            }

            const yearsArr = Array.from(yearsSet).sort((a, b) => b.localeCompare(a));
            return { ...team, _years: yearsArr };
        }));

        teams.sort((a, b) => {
            const nameCmp = (a.naam || a.id).localeCompare(b.naam || b.id, 'nl');
            if (nameCmp !== 0) return nameCmp;
            return (b._years[0] || '').localeCompare(a._years[0] || '');
        });

        container.innerHTML = teams.map(team => {
            const isCurrentTeam = team.id === state.teamId;
            const escId = team.id.replace(/'/g, "\\'");
            const loginList = loginUsersByTeam[team.id] || [];
            const vakCount = Array.isArray(team.vakken) ? team.vakken.length : 0;
            const docCount = Array.isArray(team.docenten) ? team.docenten.length : 0;
            const infoHint = loginList.length > 0
                ? `Inlogaccounts: ${loginList.join(', ')}`
                : 'Geen inlogaccounts gekoppeld';

            const yearChips = team._years.map(sj => {
                const isActiveYear = isCurrentTeam && sj === state.schooljaarId;
                const escSj = sj.replace(/'/g, "\\'");
                const canDeleteYear = team._years.length > 1;
                return `
                    <span class="admin-year-chip ${isActiveYear ? 'active' : ''}">
                        <button type="button" class="admin-year-chip-btn" onclick="openTeamAtSchooljaar('${escId}', '${escSj}')" title="Open ${escapeHtml(team.naam || team.id)} in schooljaar '${escapeHtml(sj)}">'${escapeHtml(sj)}</button>
                        ${canDeleteYear ? `<button type="button" class="admin-year-chip-del" onclick="deleteTeamSchooljaar('${escId}', '${escSj}', event)" title="Verwijder alleen schooljaar '${escapeHtml(sj)} uit dit team">×</button>` : ''}
                    </span>
                `;
            }).join('');

            return `
                <div class="admin-team-card ${isCurrentTeam ? 'is-active' : ''}">
                    <div class="admin-team-card-top">
                        <div class="admin-team-title-wrap">
                            <span class="team-name">${escapeHtml(team.naam || team.id)}</span>
                            ${isCurrentTeam ? '<span class="admin-team-active-tag">actief</span>' : ''}
                            <span class="admin-team-meta" title="${escapeHtml(infoHint)}">${docCount} 👥 • ${vakCount} vakken</span>
                        </div>
                        <span class="team-actions">
                            <button type="button" class="btn-icon-small" onclick="editTeamSettings('${escId}')" title="Teamnaam wijzigen">✏️</button>
                            <button type="button" class="btn-icon-small btn-danger-icon" onclick="deleteTeam('${escId}')" title="Hele team verwijderen">🗑️</button>
                        </span>
                    </div>
                    <div class="admin-team-years-row">
                        ${yearChips}
                        <button type="button" class="admin-add-year-btn" onclick="openNewTeamYearModal('${escId}')" title="Start een nieuw schooljaar binnen dit team (met keuze om curriculum, teamleden en taken over te nemen)">+ Jaar</button>
                    </div>
                </div>
            `;
        }).join('');

    } catch (error) {
        console.error('Error loading teams list:', error);
        container.innerHTML = '<p class="empty-state small">Fout bij laden</p>';
    }
}

// Open a specific team directly at a specific schooljaar (from Admin team cards)
async function openTeamAtSchooljaar(teamId, schooljaarId) {
    if (!teamId) return;
    if (state.teamId !== teamId) {
        localStorage.setItem(`selectedSchooljaar_${teamId}`, schooljaarId);
        await switchActiveTeam(teamId);
        await setupTeamSwitcher();
        await loadTeamsList();
    } else if (state.schooljaarId !== schooljaarId) {
        await switchActiveSchooljaar(schooljaarId);
        await loadTeamsList();
    }
}
window.openTeamAtSchooljaar = openTeamAtSchooljaar;

// Delete a single schooljaar inside a team (only allowed if team has 2+ schooljaren)
async function deleteTeamSchooljaar(teamId, schooljaarId, event) {
    if (event) event.stopPropagation();
    if (!isUserAdmin()) return;

    try {
        const { collection, doc, getDoc, getDocs, deleteDoc, setDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const teamSnap = await getDoc(doc(db, 'teams', teamId));
        if (!teamSnap.exists()) return;
        const teamData = teamSnap.data();
        const teamNaam = teamData.naam || teamId;

        const yearsSet = new Set();
        if (Array.isArray(teamData.teamSchooljaren)) {
            teamData.teamSchooljaren.forEach(y => { if (y) yearsSet.add(y); });
        }
        if (teamData.schooljaarId || teamData.schooljaar) yearsSet.add(teamData.schooljaarId || teamData.schooljaar);
        try {
            const jSnap = await getDocs(collection(db, 'teams', teamId, 'jaren'));
            jSnap.forEach(d => yearsSet.add(d.id));
        } catch (e) { /* ignore */ }

        if (yearsSet.size <= 1) {
            alert('Dit is het enige schooljaar van dit team. Verwijder het hele team als je het niet meer nodig hebt.');
            return;
        }

        if (!confirm(`Weet je zeker dat je schooljaar '${schooljaarId} binnen team "${teamNaam}" wilt verwijderen?\n\nAlle lessen, teamleden en toewijzingen van '${schooljaarId} worden gewist. De andere schooljaren van "${teamNaam}" blijven volledig bewaard.`)) {
            return;
        }

        // Cancel pending saves if deleting the active year
        if (state.teamId === teamId && state.schooljaarId === schooljaarId && window.saveTimeout) {
            clearTimeout(window.saveTimeout);
            window.saveTimeout = null;
        }

        // Delete subcollection doc
        try {
            await deleteDoc(doc(db, 'teams', teamId, 'jaren', schooljaarId));
        } catch (e) {
            console.warn('Subcollection year delete warning:', e);
        }

        yearsSet.delete(schooljaarId);
        const remainingYears = Array.from(yearsSet).sort((a, b) => b.localeCompare(a));
        const nextActive = remainingYears[0] || '';

        const rootUpdate = {
            teamSchooljaren: remainingYears
        };
        if (teamData.activeSchooljaarId === schooljaarId) {
            rootUpdate.activeSchooljaarId = nextActive;
        }
        if (teamData.schooljaarId === schooljaarId) {
            rootUpdate.schooljaarId = nextActive;
        }
        await setDoc(doc(db, 'teams', teamId), rootUpdate, { merge: true });

        if (state.teamId === teamId && state.schooljaarId === schooljaarId && nextActive) {
            await switchActiveSchooljaar(nextActive);
        } else if (state.teamId === teamId) {
            state.teamSchooljaren = remainingYears;
            updateSchooljaarSwitcher();
        }

        await loadTeamsList();
        showToast(`🗑️ Schooljaar '${schooljaarId} verwijderd uit ${teamNaam}`);
    } catch (error) {
        console.error('Error deleting team schooljaar:', error);
        alert('Fout bij verwijderen van schooljaar: ' + error.message);
    }
}
window.deleteTeamSchooljaar = deleteTeamSchooljaar;

// Delete team (bulletproof: checks login users by name, cancels pending saves, cleans subcollection & switcher)
async function deleteTeam(teamId) {
    try {
        const { collection, getDocs, doc, getDoc, deleteDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        // Read team details first so confirmation is 100% explicit
        const teamSnap = await getDoc(doc(db, 'teams', teamId));
        if (!teamSnap.exists()) {
            alert('Team bestaat niet meer.');
            await loadTeamsList();
            await setupTeamSwitcher();
            return;
        }
        const team = teamSnap.data();
        const teamNaam = team.naam || teamId;
        const sjLabel = team.activeSchooljaarId || team.schooljaarId || team.schooljaar || '';
        const vakCount = Array.isArray(team.vakken) ? team.vakken.length : 0;
        const docCount = Array.isArray(team.docenten) ? team.docenten.length : 0;
        const toewCount = Array.isArray(team.toewijzingen) ? team.toewijzingen.length : 0;

        // Check if any login users are still linked to this team
        const usersSnapshot = await getDocs(collection(db, 'users'));
        const linkedUsers = [];
        usersSnapshot.forEach(userDoc => {
            const u = userDoc.data();
            if (u.teamId === teamId) {
                linkedUsers.push(u.afkorting || u.naam || u.email || userDoc.id);
            }
        });

        if (linkedUsers.length > 0) {
            alert(
                `Kan team "${teamNaam}"${sjLabel ? ` ('${sjLabel})` : ''} niet verwijderen:\n\n` +
                `De volgende inloggebruiker(s) zijn nog gekoppeld aan dit team:\n• ${linkedUsers.join('\n• ')}\n\n` +
                `Klik links onder "Inloggebruikers" op ✏️ bij deze gebruiker(s) om ze eerst aan het andere team te koppelen.`
            );
            return;
        }

        const dataSummary = `${docCount} teamleden, ${vakCount} vakken, ${toewCount} toewijzingen`;
        if (!confirm(
            `Weet je zeker dat je team "${teamNaam}"${sjLabel ? ` ('${sjLabel})` : ''} wilt verwijderen?\n\n` +
            `ID: ${teamId}\nInhoud: ${dataSummary}\n\nDit kan niet ongedaan worden gemaakt.`
        )) {
            return;
        }

        // Extra safety confirmation if this team actually contains data
        if (vakCount > 0 || toewCount > 0) {
            if (!confirm(`⚠️ LET OP: Team "${teamNaam}"${sjLabel ? ` ('${sjLabel})` : ''} bevat nog ${dataSummary}!\n\nKlik op OK om definitief te verwijderen, of Annuleren om te stoppen.`)) {
                return;
            }
        }

        // If deleting the currently active team, cancel pending saves & realtime listener FIRST
        const wasActiveTeam = (state.teamId === teamId);
        if (wasActiveTeam) {
            if (window.saveTimeout) {
                clearTimeout(window.saveTimeout);
                window.saveTimeout = null;
            }
            if (typeof _localSaveTimer !== 'undefined' && _localSaveTimer) {
                clearTimeout(_localSaveTimer);
                _localSaveTimer = null;
            }
            if (teamDataUnsubscribe) {
                teamDataUnsubscribe();
                teamDataUnsubscribe = null;
            }
        }

        // Delete any subcollection docs in teams/{teamId}/jaren/* (best-effort)
        try {
            const jarenSnap = await getDocs(collection(db, 'teams', teamId, 'jaren'));
            const deletes = [];
            jarenSnap.forEach(jd => deletes.push(deleteDoc(doc(db, 'teams', teamId, 'jaren', jd.id))));
            if (deletes.length > 0) await Promise.all(deletes);
        } catch (e) {
            console.warn('Could not clean up subcollection /jaren on deleteTeam:', e.code || e.message);
        }

        // Delete team document
        await deleteDoc(doc(db, 'teams', teamId));
        localStorage.removeItem(`selectedSchooljaar_${teamId}`);
        console.log('Team deleted:', teamId);

        // Reload all team lists & top switcher
        await loadTeamsList();
        await loadTeamsDropdown();
        await setupTeamSwitcher();

        // If we just deleted the active team, switch cleanly to the first remaining team
        if (wasActiveTeam) {
            const remainingSnap = await getDocs(collection(db, 'teams'));
            let nextTeamId = '';
            remainingSnap.forEach(d => { if (!nextTeamId) nextTeamId = d.id; });
            await switchActiveTeam(nextTeamId);
            await setupTeamSwitcher();
        }

        showToast(`🗑️ Team "${teamNaam}"${sjLabel ? ` ('${sjLabel})` : ''} is verwijderd.`);

    } catch (error) {
        console.error('Error deleting team:', error);
        alert('Fout bij verwijderen: ' + error.message);
    }
}

// Edit team settings - open modal (rename team)
async function editTeamSettings(teamId) {
    try {
        const { doc, getDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const teamDoc = await getDoc(doc(db, 'teams', teamId));
        if (!teamDoc.exists()) {
            alert('Team niet gevonden');
            return;
        }

        const team = teamDoc.data();

        // Populate modal
        document.getElementById('edit-team-id').value = teamId;
        const naamInput = document.getElementById('edit-team-naam-input');
        if (naamInput) {
            naamInput.value = team.naam || teamId;
        }

        // Show modal
        document.getElementById('edit-team-modal').style.display = 'flex';
        if (naamInput) setTimeout(() => naamInput.focus(), 50);

    } catch (error) {
        console.error('Error loading team:', error);
        alert('Fout bij laden: ' + error.message);
    }
}

function closeEditTeamModal() {
    document.getElementById('edit-team-modal').style.display = 'none';
}

async function saveEditTeam() {
    try {
        const { doc, setDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const teamId = document.getElementById('edit-team-id').value;
        const newNaam = document.getElementById('edit-team-naam-input')?.value.trim() || '';

        if (!newNaam) {
            alert('Vul een teamnaam in.');
            return;
        }

        await setDoc(doc(db, 'teams', teamId), {
            naam: newNaam
        }, { merge: true });

        if (state.teamId === teamId) {
            state.teamNaam = newNaam;
        }

        closeEditTeamModal();
        await loadTeamsList();
        await loadTeamsDropdown();
        await setupTeamSwitcher();
        showToast(`✓ Teamnaam gewijzigd naar "${newNaam}"`);

    } catch (error) {
        console.error('Error saving team:', error);
        alert('Fout bij opslaan: ' + error.message);
    }
}

// Duplicate team to new school year
async function duplicateTeam(teamId) {
    try {
        const { doc, getDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const teamDoc = await getDoc(doc(db, 'teams', teamId));
        if (!teamDoc.exists()) {
            alert('Team niet gevonden');
            return;
        }

        const team = teamDoc.data();

        // Store source team info
        document.getElementById('duplicate-team-source-id').value = teamId;
        document.getElementById('duplicate-team-source-name').textContent = team.naam || teamId;

        // Suggest new name
        document.getElementById('duplicate-team-name').value = team.naam || teamId;

        // Populate schooljaar dropdown
        const schooljaarSelect = document.getElementById('duplicate-team-schooljaar');
        schooljaarSelect.innerHTML = '<option value="">-- Selecteer schooljaar --</option>';

        const { collection, getDocs } = window.firebaseFunctions;
        const schooljarenSnapshot = await getDocs(collection(db, 'schooljaren'));
        const schooljaren = [];
        schooljarenSnapshot.forEach(doc => {
            schooljaren.push({ id: doc.id, ...doc.data() });
        });
        schooljaren.sort((a, b) => (b.naam || b.id).localeCompare(a.naam || a.id));

        schooljaren.forEach(sj => {
            const option = document.createElement('option');
            option.value = sj.id;
            option.textContent = sj.naam || sj.id;
            schooljaarSelect.appendChild(option);
        });

        // Reset checkbox
        document.getElementById('duplicate-team-include-toewijzingen').checked = false;

        // Show modal
        document.getElementById('duplicate-team-modal').style.display = 'flex';

    } catch (error) {
        console.error('Error opening duplicate modal:', error);
        alert('Fout bij openen: ' + error.message);
    }
}

function closeDuplicateTeamModal() {
    document.getElementById('duplicate-team-modal').style.display = 'none';
}

async function executeDuplicateTeam() {
    try {
        const { doc, getDoc, setDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const sourceTeamId = document.getElementById('duplicate-team-source-id').value;
        const newTeamName = document.getElementById('duplicate-team-name').value.trim();
        const newSchooljaar = document.getElementById('duplicate-team-schooljaar').value;
        const includeToewijzingen = document.getElementById('duplicate-team-include-toewijzingen').checked;

        if (!newTeamName) {
            alert('Vul een teamnaam in');
            return;
        }

        if (!newSchooljaar) {
            alert('Selecteer een schooljaar');
            return;
        }

        // Get source team data
        const sourceTeamDoc = await getDoc(doc(db, 'teams', sourceTeamId));
        if (!sourceTeamDoc.exists()) {
            alert('Bron team niet gevonden');
            return;
        }
        const sourceTeam = sourceTeamDoc.data();

        // Generate new team ID
        const newTeamId = newTeamName
            .toLowerCase()
            .replace(/\s+/g, '-')
            .replace(/[^a-z0-9-]/g, '')
            .substring(0, 20);

        // Check if new team already exists
        const existingTeam = await getDoc(doc(db, 'teams', newTeamId));
        if (existingTeam.exists()) {
            alert(`Team met ID "${newTeamId}" bestaat al! Kies een andere naam.`);
            return;
        }

        // Copy team data
        const newTeamData = {
            ...sourceTeam,
            naam: newTeamName,
            schooljaarId: newSchooljaar,
            schooljaar: newSchooljaar,
            createdAt: new Date().toISOString(),
            duplicatedFrom: sourceTeamId
        };

        // Reset toewijzingen if not included
        if (!includeToewijzingen) {
            newTeamData.toewijzingen = [];
            newTeamData.docentTaken = [];
        } else {
            // Filter toewijzingen to only include existing team members in sourceTeam.docenten
            const validTeamMemberIds = new Set(
                (sourceTeam.docenten || []).map(d => d.id).filter(Boolean)
            );

            // Filter toewijzingen - only keep those with valid team members
            if (sourceTeam.toewijzingen && Array.isArray(sourceTeam.toewijzingen)) {
                newTeamData.toewijzingen = sourceTeam.toewijzingen.filter(t => {
                    return t.docentId && validTeamMemberIds.has(t.docentId);
                });
            }

            // Filter docentTaken - only keep those with valid team members
            if (sourceTeam.docentTaken && Array.isArray(sourceTeam.docentTaken)) {
                newTeamData.docentTaken = sourceTeam.docentTaken.filter(dt => {
                    return dt.docentId && validTeamMemberIds.has(dt.docentId);
                });
            }
        }

        await setDoc(doc(db, 'teams', newTeamId), newTeamData);

        closeDuplicateTeamModal();
        alert(`Team "${newTeamName}" is aangemaakt als kopie van "${sourceTeam.naam}"!`);
        await loadTeamsList();
        await loadTeamsDropdown();

    } catch (error) {
        console.error('Error duplicating team:', error);
        alert('Fout bij dupliceren: ' + error.message);
    }
}


// Create new team
async function createNewTeam() {
    const teamName = document.getElementById('new-team-name').value.trim();
    const schooljaarId = document.getElementById('new-team-schooljaar')?.value || '';

    if (!teamName) {
        alert('Vul een teamnaam in');
        return;
    }

    if (!schooljaarId) {
        alert('Selecteer een schooljaar');
        return;
    }

    // Auto-generate clean ID from name (lowercase, replace spaces with dashes, remove special chars)
    const teamId = teamName
        .toLowerCase()
        .replace(/\s+/g, '-')
        .replace(/[^a-z0-9-]/g, '')
        .substring(0, 20);

    try {
        const { doc, setDoc, getDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        // Check if team already exists
        const existingTeam = await getDoc(doc(db, 'teams', teamId));
        if (existingTeam.exists()) {
            alert(`Team "${teamName}" bestaat al!`);
            return;
        }

        // Create team with initial schooljaarId reference
        await setDoc(doc(db, 'teams', teamId), {
            naam: teamName,
            schooljaarId: schooljaarId,
            activeSchooljaarId: schooljaarId,
            teamSchooljaren: [schooljaarId],
            createdAt: new Date().toISOString()
        });

        console.log('Team created:', teamId, teamName, 'schooljaar:', schooljaarId);

        // Clear form
        document.getElementById('new-team-name').value = '';
        const dropdown = document.getElementById('new-team-schooljaar');
        if (dropdown) dropdown.selectedIndex = 0;

        // Reload lists & top team switcher
        await loadTeamsList();
        await loadTeamsDropdown();
        await setupTeamSwitcher();

        showToast(`✓ Team "${teamName}" aangemaakt (startjaar '${schooljaarId})`);

    } catch (error) {
        console.error('Error creating team:', error);
        alert('Fout bij aanmaken: ' + error.message);
    }
}

// Load users list
async function loadUsersList() {
    const container = document.getElementById('users-list');
    if (!container) return;

    try {
        const { collection, getDocs } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const snapshot = await getDocs(collection(db, 'users'));

        if (snapshot.empty) {
            container.innerHTML = '<p class="empty-state">Nog geen gebruikers</p>';
            return;
        }

        const users = [];
        snapshot.forEach(doc => {
            users.push({ id: doc.id, ...doc.data() });
        });

        // Sort by 2nd letter of afkorting (then 3rd, etc.)
        users.sort((a, b) => {
            const afkA = (a.afkorting || a.naam || '').toLowerCase();
            const afkB = (b.afkorting || b.naam || '').toLowerCase();
            // Compare starting from 2nd character (index 1)
            const sortKeyA = afkA.substring(1) + afkA.charAt(0);
            const sortKeyB = afkB.substring(1) + afkB.charAt(0);
            return sortKeyA.localeCompare(sortKeyB);
        });

        // Build header row (login accounts only — teamleden FTE are managed under Teamleden)
        const headerRow = `
            <div class="user-row user-row-header">
                <span>Afkorting</span>
                <span>Team</span>
                <span>Rol</span>
                <span>Laatst gezien</span>
                <span></span>
            </div>
        `;

        // Helper function to format lastSeen
        const formatLastSeen = (lastSeenStr) => {
            if (!lastSeenStr) return '<span class="last-seen never">Nooit</span>';

            const lastSeen = new Date(lastSeenStr);
            const now = new Date();
            const diffMs = now - lastSeen;
            const diffMins = Math.floor(diffMs / 60000);
            const diffHours = Math.floor(diffMs / 3600000);
            const diffDays = Math.floor(diffMs / 86400000);

            let text, cssClass;
            if (diffMins < 5) {
                text = 'Nu online';
                cssClass = 'online';
            } else if (diffMins < 60) {
                text = `${diffMins} min`;
                cssClass = 'recent';
            } else if (diffHours < 24) {
                text = `${diffHours} uur`;
                cssClass = 'today';
            } else if (diffDays < 7) {
                text = `${diffDays} dag${diffDays > 1 ? 'en' : ''}`;
                cssClass = 'week';
            } else {
                text = lastSeen.toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' });
                cssClass = 'old';
            }
            return `<span class="last-seen ${cssClass}">${text}</span>`;
        };

        // Put authorized login roles first, legacy blocked 'teamlid' accounts below
        users.sort((a, b) => {
            const authA = isAuthorizedRole(a.rol) ? 0 : 1;
            const authB = isAuthorizedRole(b.rol) ? 0 : 1;
            if (authA !== authB) return authA - authB;
            const afkA = (a.afkorting || a.naam || '').toLowerCase();
            const afkB = (b.afkorting || b.naam || '').toLowerCase();
            const sortKeyA = afkA.substring(1) + afkA.charAt(0);
            const sortKeyB = afkB.substring(1) + afkB.charAt(0);
            return sortKeyA.localeCompare(sortKeyB);
        });

        container.innerHTML = headerRow + users.map(user => {
            const rolLabels = {
                'admin': 'Admin',
                'teamleider': 'Teamleider',
                'onderwijsplanner': 'Onderwijsplanner',
                'teamlid': 'Teamlid (geblokkeerd)'
            };
            const isBlocked = !isAuthorizedRole(user.rol);
            const rolLabel = rolLabels[user.rol] || 'Teamlid (geblokkeerd)';
            const teamLabel = user.teamId || '-';
            const lastSeenDisplay = formatLastSeen(user.lastSeen);

            return `
                <div class="user-row ${isBlocked ? 'user-row-blocked' : ''}">
                    <span class="afkorting">${escapeHtml(user.afkorting || '')}</span>
                    <span class="team">${escapeHtml(teamLabel)}</span>
                    <span class="role ${isBlocked ? 'role-blocked' : ''}">${rolLabel}</span>
                    <span class="last-seen-cell">${lastSeenDisplay}</span>
                    <span class="actions">
                        <button onclick="editUser('${user.id}')" title="Bewerken">✏️</button>
                        <button onclick="deleteUser('${user.id}')" title="Verwijderen">🗑️</button>
                    </span>
                </div>
            `;
        }).join('');

    } catch (error) {
        console.error('Error loading users:', error);
        container.innerHTML = '<p class="empty-state">Fout bij laden</p>';
    }
}

// Create new login user (admin / teamleider / onderwijsplanner)
async function createNewUser() {
    const afkorting = document.getElementById('new-user-afkorting').value.trim().toLowerCase();
    const password = document.getElementById('new-user-password').value;
    const rol = document.getElementById('new-user-role').value;
    const teamId = document.getElementById('new-user-team').value;

    // Generate internal email from afkorting
    const email = `${afkorting}@werkverdelings.app`;

    // Validation
    if (!afkorting || !password || !teamId) {
        alert('Vul alle verplichte velden in (afkorting, wachtwoord, team)');
        return;
    }

    if (!isAuthorizedRole(rol)) {
        alert('Alleen rollen Admin, Teamleider en Planner kunnen inloggen.');
        return;
    }

    if (password.length < 6) {
        alert('Wachtwoord moet minimaal 6 tekens zijn');
        return;
    }

    try {
        const { createUserWithEmailAndPassword, signOut, doc, setDoc } = window.firebaseFunctions;
        const primaryAuth = window.firebaseAuth;
        const creatorAuth = (typeof window.getFirebaseSecondaryAuth === 'function' ? window.getFirebaseSecondaryAuth() : null) || primaryAuth;
        const db = window.firebaseDb;
        const currentUser = primaryAuth.currentUser;

        // Create Firebase Auth account on secondary auth so admin stays signed in
        const userCredential = await createUserWithEmailAndPassword(creatorAuth, email, password);
        const newUserId = userCredential.user.uid;

        // Create Firestore user profile (written using primary admin session)
        await setDoc(doc(db, 'users', newUserId), {
            email: email,
            naam: afkorting,
            afkorting: afkorting,
            rol: rol,
            teamId: teamId,
            createdAt: new Date().toISOString(),
            createdBy: currentUser?.uid || 'unknown'
        });

        console.log('Login user created:', afkorting, rol);

        // Clear form
        document.getElementById('new-user-afkorting').value = '';
        document.getElementById('new-user-password').value = '';

        // Clean up secondary auth session without disturbing admin session
        if (creatorAuth !== primaryAuth) {
            await signOut(creatorAuth);
            await loadUsersList();
            alert(`Inlogaccount "${afkorting}" (${rol}) is aangemaakt!`);
        } else {
            await signOut(primaryAuth);
            showLoginModal();
        }

    } catch (error) {
        console.error('Error creating user:', error);

        let message = 'Er ging iets mis bij het aanmaken.';
        switch (error.code) {
            case 'auth/email-already-in-use':
                message = 'Deze afkorting heeft al een inlogaccount.';
                break;
            case 'auth/invalid-email':
                message = 'Ongeldige afkorting.';
                break;
            case 'auth/weak-password':
                message = 'Wachtwoord is te zwak (min. 6 tekens).';
                break;
        }

        alert(message);
    }
}

// User Edit Functions
async function editUser(userId) {
    if (!userId) return;

    try {
        const { doc, getDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const userDoc = await getDoc(doc(db, 'users', userId));
        if (!userDoc.exists()) {
            alert('Gebruiker niet gevonden');
            return;
        }

        const userData = userDoc.data();

        document.getElementById('edit-user-id').value = userId;
        document.getElementById('edit-user-afkorting').value = userData.afkorting || '';
        const roleSelect = document.getElementById('edit-user-role');
        roleSelect.value = isAuthorizedRole(userData.rol) ? userData.rol : 'teamleider';

        // Populate teams dropdown in edit modal by copying options from the creation form
        const editTeamSelect = document.getElementById('edit-user-team');
        const newTeamSelect = document.getElementById('new-user-team');

        if (newTeamSelect && editTeamSelect) {
            editTeamSelect.innerHTML = newTeamSelect.innerHTML;
            editTeamSelect.value = userData.teamId;
        }

        document.getElementById('edit-user-modal').style.display = 'flex';

    } catch (err) {
        console.error("Error editing user", err);
        alert("Fout bij ophalen gebruiker");
    }
}

function closeEditUserModal() {
    document.getElementById('edit-user-modal').style.display = 'none';
}

async function saveEditUser() {
    const userId = document.getElementById('edit-user-id').value;
    const teamId = document.getElementById('edit-user-team').value;
    const rol = document.getElementById('edit-user-role').value;

    if (!userId || !teamId || !rol) {
        alert('Vul alle verplichte velden in');
        return;
    }

    try {
        const { doc, updateDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;
        const auth = window.firebaseAuth;

        const updates = {
            teamId: teamId,
            rol: rol,
            lastModified: new Date().toISOString()
        };

        await updateDoc(doc(db, 'users', userId), updates);

        closeEditUserModal();
        await loadUsersList();

        // Update user indicator if we edited ourselves
        if (auth.currentUser && userId === auth.currentUser.uid) {
            currentUserProfile = { ...currentUserProfile, ...updates };
            updateUserIndicator();
        }

    } catch (err) {
        console.error("Error saving user", err);
        alert("Fout bij opslaan: " + err.message);
    }
}

async function deleteUser(userId) {
    try {
        const { doc, deleteDoc, getDoc } = window.firebaseFunctions;
        const db = window.firebaseDb;

        // Get user info first
        const userDoc = await getDoc(doc(db, 'users', userId));
        if (!userDoc.exists()) {
            alert('Gebruiker niet gevonden');
            return;
        }
        const userData = userDoc.data();
        const userAfkorting = userData.afkorting || userData.naam || 'deze gebruiker';

        if (!confirm(`Weet je zeker dat je het inlogprofiel van "${userAfkorting}" wilt verwijderen?\n\nEventuele teamleden en les-toewijzingen blijven onaangeroerd. Het Auth-account kan eventueel apart in de Firebase Console verwijderd worden.`)) {
            return;
        }

        // Delete user profile
        await deleteDoc(doc(db, 'users', userId));

        console.log('Login user profile deleted:', userId);
        await loadUsersList();

    } catch (err) {
        console.error("Error deleting user", err);
        alert("Fout bij verwijderen: " + err.message);
    }
}

// ============================================
// ADMIN - SUPER USER FUNCTIONS
// ============================================

// Check if current user is admin
function isUserAdmin() {
    return currentUserProfile?.rol === 'admin' || currentUserProfile?.isAdmin === true;
}

// All logged-in users (admin, teamleider, onderwijsplanner) can edit team data
function canUserEdit() {
    return isAuthorizedRole(state.currentUser.rol);
}

// Keep stub returning null since login accounts are separate from teamleden
function getCurrentUserDocentId() {
    return null;
}

function isViewingOwnData() {
    return true;
}

// Setup team switcher for admins
async function setupTeamSwitcher() {
    const switcher = document.getElementById('team-switcher');
    const select = document.getElementById('active-team-select');

    if (!switcher || !select) return;

    // Only show for admins
    if (!isUserAdmin()) {
        switcher.style.display = 'none';
        return;
    }

    switcher.style.display = 'flex';

    try {
        const { collection, getDocs } = window.firebaseFunctions;
        const db = window.firebaseDb;

        const snapshot = await getDocs(collection(db, 'teams'));
        const allTeams = [];
        snapshot.forEach(d => allTeams.push({ id: d.id, ...d.data() }));
        allTeams.sort((a, b) => (a.naam || a.id).localeCompare(b.naam || b.id, 'nl'));

        select.innerHTML = '<option value="">-- Alle teams --</option>';

        allTeams.forEach(team => {
            const option = document.createElement('option');
            option.value = team.id;
            option.textContent = formatTeamSelectLabel(team, allTeams);
            if (team.id === state.teamId) {
                option.selected = true;
            }
            select.appendChild(option);
        });

    } catch (error) {
        console.error('Error loading teams for switcher:', error);
    }
}

// Switch active team (for admins)
async function switchActiveTeam(teamId) {
    if (!isUserAdmin()) {
        alert('Je hebt geen toegang tot deze functie.');
        return;
    }

    console.log('Switching to team:', teamId || 'all teams');

    // Flush any pending unsaved changes before switching teams
    if (window.saveTimeout) {
        clearTimeout(window.saveTimeout);
        window.saveTimeout = null;
        try { await saveTeamDataToFirestore(); } catch (e) { console.error(e); }
    }

    // Store in localStorage for persistence across refresh
    if (teamId) {
        localStorage.setItem('adminSelectedTeam', teamId);
    } else {
        localStorage.removeItem('adminSelectedTeam');
    }

    state.teamId = teamId || 'all-teams';

    // CRITICAL: Clear state FIRST before loading new team data
    state.leerjaren = [];
    state.vakken = [];
    state.docenten = [];
    state.toewijzingen = [];
    state.taken = [];
    state.docentTaken = [];
    state.schooljaarId = '';
    state.rootLegacySchooljaarId = '';
    state.teamSchooljaren = [];
    state.basisweken = { 1: 8, 2: 8, 3: 8, 4: 8 };
    state.wekenPerPeriode = { 1: 10, 2: 10, 3: 10, 4: 10 };
    assignmentUndoStack = [];

    if (teamId) {
        // Load specific team data (this will populate state with the correct team's data)
        await loadTeamDataFromFirestore();
        subscribeToTeamData();
    }
    // For "all teams" view, state is already cleared above

    // Reset view states
    klassenState.geselecteerdLeerjaar = null;
    klassenState.geselecteerdeKlas = null;
    klassenState.geselecteerdVak = 'alle';
    clearBrushMode();
    closeQuickAssignPopover();

    // Reload save states
    await renderSavedStatesFirestore();

    // Re-render everything
    renderAll();

    // Update UI indicators
    updateUserIndicator();

    console.log('Team switch complete, now viewing:', state.teamId);
}

// Load all save states for admins (across all teams)
async function loadAllSaveStatesForAdmin() {
    if (!isUserAdmin()) {
        return loadSaveStatesFromFirestore();
    }

    try {
        const { collection, getDocs } = window.firebaseFunctions;
        const db = window.firebaseDb;

        // Get all save states
        const snapshot = await getDocs(collection(db, 'saveStates'));
        const saveStates = [];

        snapshot.forEach(doc => {
            saveStates.push({
                id: doc.id,
                ...doc.data()
            });
        });

        // Sort by timestamp, most recent first
        saveStates.sort((a, b) => {
            const dateA = new Date(a.timestamp || a.datum || 0);
            const dateB = new Date(b.timestamp || b.datum || 0);
            return dateB - dateA;
        });

        return saveStates;

    } catch (error) {
        console.error('Error loading all save states:', error);
        return [];
    }
}

// ============================================
// STATE MANAGEMENT
// ============================================

const state = {
    leerjaren: [], // { naam, aantalKlassen, prefix, klassen[] }
    vakken: [],
    docenten: [],
    toewijzingen: [], // { blokjeId, docentId, periode }
    basisweken: { 1: 8, 2: 8, 3: 8, 4: 8 }, // aantal lesweken per periode
    basiswekenOpgeslagen: false, // track if basisweken have been saved
    wekenPerPeriode: { 1: 10, 2: 10, 3: 10, 4: 10 }, // totaal weken per periode voor taken
    wekenOpgeslagen: false, // track if weken have been saved
    taken: [], // { id, naam, urenPerPeriode: {1,2,3,4}, voorIedereen: boolean }
    docentTaken: [], // { docentId, taakId, periodes: {1,2,3,4} }
    geselecteerdeDocent: null,
    // User and team management
    currentUser: {
        id: null,
        naam: '',
        rol: null, // 'admin', 'teamleider', 'onderwijsplanner'
        teamId: 'default-team'
    },
    teamId: 'default-team', // All data belongs to this team
    teamNaam: '',
    schooljaarId: '',
    rootLegacySchooljaarId: '',
    teamSchooljaren: [], // Schooljaren active within the current team (sorted newest first)
    allSchooljaren: []   // Global catalog of schooljaren from Firestore
};

// Generate unique IDs
function generateId() {
    return 'id-' + Date.now() + '-' + Math.random().toString(36).substr(2, 9);
}

// ============================================
// HIGH-SPEED STATE INDEX & LOCAL STORAGE
// ============================================

let _stateIndex = null;
let _localSaveTimer = null;
let _cachedAdminHoverText = null;

function invalidateStateIndex() {
    _stateIndex = null;
}

function flushLocalStorageSave() {
    if (_localSaveTimer) {
        clearTimeout(_localSaveTimer);
        _localSaveTimer = null;
    }
    try {
        localStorage.setItem('werkverdelingsapp-state', JSON.stringify(state));
    } catch (e) {
        console.warn('localStorage save failed:', e);
    }
}

window.addEventListener('beforeunload', () => {
    if (_localSaveTimer) flushLocalStorageSave();
    if (window.saveTimeout) {
        clearTimeout(window.saveTimeout);
        window.saveTimeout = null;
    }
    if (teamDataUnsubscribe) {
        teamDataUnsubscribe();
        teamDataUnsubscribe = null;
    }
});
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && _localSaveTimer) {
        flushLocalStorageSave();
    }
});

function saveToLocalStorage(immediate = false, skipFirestore = false) {
    invalidateStateIndex();

    if (immediate) {
        flushLocalStorageSave();
    } else {
        if (_localSaveTimer) clearTimeout(_localSaveTimer);
        _localSaveTimer = setTimeout(() => {
            _localSaveTimer = null;
            flushLocalStorageSave();
        }, 250);
    }

    // Also trigger Firebase save if we have a valid persistable team and signed-in user
    if (!skipFirestore &&
        isPersistableFirestoreTeam(state.teamId) &&
        currentAuthUser &&
        window.firebaseAuth?.currentUser) {

        if (window.saveTimeout) clearTimeout(window.saveTimeout);
        window.saveTimeout = setTimeout(() => {
            window.saveTimeout = null;
            saveTeamDataToFirestore().catch(err => console.error('Auto-save failed:', err));
        }, 600);
    }
}

function loadFromLocalStorage() {
    const saved = localStorage.getItem('werkverdelingsapp-state');
    if (saved) {
        try {
            const parsed = JSON.parse(saved);
            state.leerjaren = parsed.leerjaren || [];
            state.vakken = parsed.vakken || [];
            state.docenten = parsed.docenten || [];
            state.toewijzingen = parsed.toewijzingen || [];
            state.basisweken = parsed.basisweken || { 1: 8, 2: 8, 3: 8, 4: 8 };
            state.basiswekenOpgeslagen = parsed.basiswekenOpgeslagen || false;
            state.wekenPerPeriode = parsed.wekenPerPeriode || { 1: 10, 2: 10, 3: 10, 4: 10 };
            state.wekenOpgeslagen = parsed.wekenOpgeslagen || false;
            state.taken = parsed.taken || [];
            state.docentTaken = parsed.docentTaken || [];
            state.currentUser = parsed.currentUser || { id: null, naam: '', rol: null, teamId: 'default-team' };
            state.teamId = parsed.teamId || 'default-team';
            invalidateStateIndex();
        } catch (e) {
            console.error('Error loading state:', e);
        }
    }
}

function showSaveIndicator() {
    // Auto-save indicator
}

// Update week info displays (read-only from team/schooljaar settings)
async function updateWeekInfoDisplays() {
    const schooljaarId = state.schooljaarId || state.schooljaar || '';
    const basisweken = state.basisweken || { 1: 8, 2: 8, 3: 8, 4: 8 };
    const wekenPerPeriode = state.wekenPerPeriode || { 1: 10, 2: 10, 3: 10, 4: 10 };

    // Build admin hover text (cached once per session to avoid repeated Firestore reads)
    if (_cachedAdminHoverText === null) {
        let adminHoverText = 'Beheerd door: ';
        try {
            const { collection, getDocs } = window.firebaseFunctions;
            const db = window.firebaseDb;
            const usersSnapshot = await getDocs(collection(db, 'users'));
            const admins = [];
            usersSnapshot.forEach(doc => {
                const userData = doc.data();
                if (userData.rol === 'admin') {
                    admins.push(userData.afkorting || userData.naam || 'Admin');
                }
            });
            adminHoverText += admins.length > 0 ? admins.join(', ') : '(geen admin)';
            _cachedAdminHoverText = adminHoverText;
        } catch (e) {
            adminHoverText += '(onbekend)';
            _cachedAdminHoverText = adminHoverText;
        }
    }
    const adminHoverText = _cachedAdminHoverText;

    // Lessenbeheer display
    const displaySchooljaar = document.getElementById('display-schooljaar');
    if (displaySchooljaar) {
        displaySchooljaar.textContent = schooljaarId ? `'${schooljaarId}` : '-';
    }
    const displayBasisweken = document.getElementById('display-basisweken');
    if (displayBasisweken) {
        displayBasisweken.textContent = `P1:${basisweken[1]}, P2:${basisweken[2]}, P3:${basisweken[3]}, P4:${basisweken[4]}`;
    }
    const weekInfoCard = document.getElementById('week-info-card');
    if (weekInfoCard) {
        weekInfoCard.title = adminHoverText;
    }

    // Takenbeheer display
    const takenDisplaySchooljaar = document.getElementById('taken-display-schooljaar');
    if (takenDisplaySchooljaar) {
        takenDisplaySchooljaar.textContent = schooljaarId ? `'${schooljaarId}` : '-';
    }
    const displayPeriodeweken = document.getElementById('display-periodeweken');
    if (displayPeriodeweken) {
        displayPeriodeweken.textContent = `P1:${wekenPerPeriode[1]}, P2:${wekenPerPeriode[2]}, P3:${wekenPerPeriode[3]}, P4:${wekenPerPeriode[4]}`;
    }
    const takenWeekInfoCard = document.getElementById('taken-week-info-card');
    if (takenWeekInfoCard) {
        takenWeekInfoCard.title = adminHoverText;
    }
}

// Render all UI components
function renderAll() {
    invalidateStateIndex();
    renderLeerjarenLijst();
    renderVakkenLijst();
    renderDocentenLijst();
    renderTakenLijst();
    renderTakenSelectie();
    updateDocentSelector();
    updateLeerjaarSelector();
    renderSavedStatesFirestore();

    // Update week info displays & top schooljaar switcher
    updateWeekInfoDisplays();
    if (typeof updateSchooljaarSwitcher === 'function') updateSchooljaarSwitcher();

    // Re-render active views
    if (typeof updateAllBrushBars === 'function') updateAllBrushBars();
    if (typeof renderKlassenView === 'function') renderKlassenView();
    if (typeof renderVerdelingView === 'function') renderVerdelingView();
    if (typeof renderDashboard === 'function') renderDashboard();
    if (typeof renderUrenbonnetje === 'function') renderUrenbonnetje();
}

// ============================================
// ADMIN PANEL - SAVE STATES
// ============================================

const SAVE_STATES_KEY = 'werkverdelingsapp-save-states';

function getSavedStates() {
    try {
        const saved = localStorage.getItem(SAVE_STATES_KEY);
        return saved ? JSON.parse(saved) : [];
    } catch (e) {
        return [];
    }
}

function saveSaveStates(states) {
    localStorage.setItem(SAVE_STATES_KEY, JSON.stringify(states));
}

function saveNamedState() {
    const nameInput = document.getElementById('save-state-name');
    const name = nameInput.value.trim();

    if (!name) {
        alert('Voer een naam in voor deze state');
        return;
    }

    const states = getSavedStates();
    const newState = {
        id: generateId(),
        name: name,
        date: new Date().toISOString(),
        data: JSON.parse(JSON.stringify(state)) // Deep copy
    };

    states.unshift(newState); // Add at beginning
    saveSaveStates(states);

    nameInput.value = '';
    renderSavedStates();
    alert(`State "${name}" opgeslagen!`);
}

// Smart save state - uses Firestore when logged in, localStorage otherwise
function smartSaveState() {
    const nameInput = document.getElementById('save-state-name');
    const name = nameInput.value.trim();

    if (!name) {
        alert('Voer een naam in voor deze state');
        return;
    }

    if (state.teamId && state.teamId !== 'default-team' && currentAuthUser) {
        // Use Firestore
        createSaveStateFirestore(name);
        nameInput.value = '';
    } else {
        // Fall back to localStorage
        saveNamedState();
    }
}

function loadNamedState(stateId) {
    const states = getSavedStates();
    const savedState = states.find(s => s.id === stateId);

    if (!savedState) {
        alert('State niet gevonden');
        return;
    }

    if (!confirm(`Weet je zeker dat je "${savedState.name}" wilt laden? De huidige data wordt overschreven.`)) {
        return;
    }

    // Load the saved state into current state
    const data = savedState.data;
    state.leerjaren = data.leerjaren || [];
    state.vakken = data.vakken || [];
    state.docenten = data.docenten || [];
    state.toewijzingen = data.toewijzingen || [];
    state.basisweken = data.basisweken || { 1: 8, 2: 8, 3: 8, 4: 8 };
    state.basiswekenOpgeslagen = data.basiswekenOpgeslagen || false;
    state.wekenPerPeriode = data.wekenPerPeriode || { 1: 10, 2: 10, 3: 10, 4: 10 };
    state.wekenOpgeslagen = data.wekenOpgeslagen || false;
    state.taken = data.taken || [];
    state.docentTaken = data.docentTaken || [];
    state.geselecteerdeDocent = null;

    saveToLocalStorage();
    renderAll();
    alert(`State "${savedState.name}" geladen!`);
}

function deleteNamedState(stateId) {
    const states = getSavedStates();
    const savedState = states.find(s => s.id === stateId);

    if (!savedState) return;

    if (!confirm(`Weet je zeker dat je "${savedState.name}" wilt verwijderen?`)) {
        return;
    }

    const newStates = states.filter(s => s.id !== stateId);
    saveSaveStates(newStates);
    renderSavedStates();
}

function renderSavedStates() {
    const container = document.getElementById('saved-states-list');
    if (!container) return;

    const states = getSavedStates();

    if (states.length === 0) {
        container.innerHTML = '<p class="empty-state">Geen opgeslagen states</p>';
        return;
    }

    container.innerHTML = states.map(s => {
        const date = new Date(s.date);
        const dateStr = date.toLocaleDateString('nl-NL', {
            day: 'numeric',
            month: 'short',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });

        return `
            <div class="saved-state-item">
                <div class="saved-state-info">
                    <div class="saved-state-name">${escapeHtml(s.name)}</div>
                    <div class="saved-state-date">${dateStr}</div>
                </div>
                <div class="saved-state-actions">
                    <button class="btn-load" onclick="loadNamedState('${s.id}')">📂 Laden</button>
                    <button class="btn-delete" onclick="deleteNamedState('${s.id}')">🗑️</button>
                </div>
            </div>
        `;
    }).join('');
}

// ============================================
// ADMIN PANEL - IMPORT/EXPORT
// ============================================

function exportToFile() {
    const dataStr = JSON.stringify(state, null, 2);
    const blob = new Blob([dataStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = `werkverdeling-${new Date().toISOString().split('T')[0]}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

function importFromFile(event) {
    const file = event.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = function (e) {
        try {
            const data = JSON.parse(e.target.result);

            if (!confirm('Weet je zeker dat je deze data wilt importeren? De huidige data wordt overschreven.')) {
                return;
            }

            state.leerjaren = data.leerjaren || [];
            state.vakken = data.vakken || [];
            state.docenten = data.docenten || [];
            state.toewijzingen = data.toewijzingen || [];
            state.basisweken = data.basisweken || { 1: 8, 2: 8, 3: 8, 4: 8 };
            state.basiswekenOpgeslagen = data.basiswekenOpgeslagen || false;
            state.wekenPerPeriode = data.wekenPerPeriode || { 1: 10, 2: 10, 3: 10, 4: 10 };
            state.wekenOpgeslagen = data.wekenOpgeslagen || false;
            state.taken = data.taken || [];
            state.docentTaken = data.docentTaken || [];
            state.geselecteerdeDocent = null;

            saveToLocalStorage();
            renderAll();
            alert('Data succesvol geïmporteerd!');
        } catch (err) {
            alert('Fout bij importeren: ' + err.message);
        }
    };
    reader.readAsText(file);

    // Reset file input
    event.target.value = '';
}

function resetAllData() {
    if (!confirm('WAARSCHUWING: Dit verwijdert ALLE data (teamleden, lessen, taken, toewijzingen).\n\nDeze actie kan niet ongedaan worden gemaakt!\n\nWeet je het zeker?')) {
        return;
    }

    if (!confirm('Laatste kans: Weet je ECHT zeker dat je alle data wilt wissen?')) {
        return;
    }

    state.leerjaren = [];
    state.vakken = [];
    state.docenten = [];
    state.toewijzingen = [];
    state.basisweken = { 1: 8, 2: 8, 3: 8, 4: 8 };
    state.basiswekenOpgeslagen = false;
    state.wekenPerPeriode = { 1: 10, 2: 10, 3: 10, 4: 10 };
    state.wekenOpgeslagen = false;
    state.taken = [];
    state.docentTaken = [];
    state.geselecteerdeDocent = null;
    state.currentUser = { id: null, naam: '', rol: null, teamId: 'default-team' };

    saveToLocalStorage();
    renderAll();
    alert('Alle data is gewist.');
}

// ============================================
// ROLE MANAGEMENT
// ============================================

function updateTabVisibility() {
    const role = state.currentUser.rol;

    // Admin: all tabs
    // Teamleider/Onderwijsplanner: all except Admin tab
    const allTabs = document.querySelectorAll('.nav-tab[data-view]');

    allTabs.forEach(tab => {
        const view = tab.getAttribute('data-view');

        if (role === 'admin') {
            tab.classList.remove('role-hidden');
            tab.style.display = '';
        } else {
            if (view === 'admin') {
                tab.classList.add('role-hidden');
                tab.style.display = 'none';
            } else {
                tab.classList.remove('role-hidden');
                tab.style.display = '';
            }
        }
    });

    // For non-admin, switch away from Admin tab if active
    const activeView = document.querySelector('.view.active');
    const activeViewId = activeView?.id?.replace('view-', '');
    if (role !== 'admin' && activeViewId === 'admin') {
        const dashboardTab = document.querySelector('[data-view="dashboard"]');
        if (dashboardTab) {
            dashboardTab.click();
        }
    }

    console.log('Tab visibility updated for role:', role);
}

function getCurrentUserRole() {
    return state.currentUser.rol;
}

// ============================================
// NAVIGATION
// ============================================

function initNavigation() {
    const tabs = document.querySelectorAll('.nav-tab');
    tabs.forEach(tab => {
        tab.addEventListener('click', () => {
            // Update active tab
            tabs.forEach(t => t.classList.remove('active'));
            tab.classList.add('active');

            // Show corresponding view
            const viewId = tab.dataset.view;
            document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
            document.getElementById('view-' + viewId).classList.add('active');

            // Refresh view content
            if (viewId === 'verdeling') {
                updateDocentSelector();
                renderVerdelingView();
            } else if (viewId === 'dashboard') {
                renderDashboard();
            } else if (viewId === 'klassen') {
                renderKlassenView();
            } else if (viewId === 'taken') {
                renderTakenSelectie();
            } else if (viewId === 'admin') {
                renderSavedStatesFirestore();
                loadSchooljaren();
                loadTeamsList();
                loadUsersList();
            }
            if (typeof renderUrenbonnetje === 'function') {
                renderUrenbonnetje();
            }
        });
    });
}

// ============================================
// LEERJAREN
// ============================================

function initLeerjaarForm() {
    const form = document.getElementById('form-leerjaar');
    form.addEventListener('submit', (e) => {
        e.preventDefault();

        const naam = document.getElementById('leerjaar-naam').value.trim();
        const aantalKlassen = parseInt(document.getElementById('leerjaar-klassen').value);
        const prefix = document.getElementById('leerjaar-prefix').value.trim();

        if (!naam) {
            alert('Geef een naam voor het leerjaar');
            return;
        }

        // Generate class names
        const klassen = [];
        for (let i = 1; i <= aantalKlassen; i++) {
            klassen.push(prefix + i);
        }

        // Check if leerjaar with same name already exists
        const existing = state.leerjaren.find(l => l.naam === naam);
        if (existing) {
            existing.aantalKlassen = aantalKlassen;
            existing.prefix = prefix;
            existing.klassen = klassen;
        } else {
            state.leerjaren.push({ naam, aantalKlassen, prefix, klassen });
        }

        // Sort: first by last character (year number), then by first character (opleiding)
        state.leerjaren.sort((a, b) => {
            const lastA = a.naam.slice(-1);
            const lastB = b.naam.slice(-1);
            if (lastA !== lastB) return lastA.localeCompare(lastB);
            return a.naam[0].localeCompare(b.naam[0]);
        });
        saveToLocalStorage();
        renderLeerjarenLijst();
        updateLeerjaarSelector();
        form.reset();
    });
}

function renderLeerjarenLijst() {
    const container = document.getElementById('leerjaren-lijst');
    if (state.leerjaren.length === 0) {
        container.innerHTML = '';
        return;
    }
    // Sort leerjaren alphabetically by naam
    const sortedLeerjaren = [...state.leerjaren].sort((a, b) => a.naam.localeCompare(b.naam, 'nl'));

    container.innerHTML = sortedLeerjaren.map(lj => `
        <div class="leerjaar-item">
            <div class="leerjaar-info">
                <span class="leerjaar-badge">${escapeHtml(lj.naam)}</span>
                <span class="leerjaar-details">${lj.aantalKlassen} klassen (${lj.klassen.join(', ')})</span>
            </div>
            <div class="leerjaar-actions">
                <button class="leerjaar-edit" onclick="editLeerjaar('${escapeHtml(lj.naam)}')" title="Bewerken">✏️</button>
                <button class="leerjaar-delete" onclick="deleteLeerjaar('${escapeHtml(lj.naam)}')" title="Verwijderen">🗑️</button>
            </div>
        </div>
    `).join('');
}

function deleteLeerjaar(naam) {
    if (!confirm(`'${naam}' verwijderen? Alle gekoppelde vakken worden ook verwijderd.`)) return;
    state.leerjaren = state.leerjaren.filter(l => l.naam !== naam);
    state.vakken = state.vakken.filter(v => v.leerjaar !== naam);
    saveToLocalStorage();
    renderLeerjarenLijst();
    renderVakkenLijst();
    updateLeerjaarSelector();
}

// Edit Leerjaar functionality
let editLeerjaarState = { naam: '', klassen: [] };

function editLeerjaar(naam) {
    const leerjaar = state.leerjaren.find(l => l.naam === naam);
    if (!leerjaar) return;

    editLeerjaarState = {
        naam: leerjaar.naam,
        klassen: [...leerjaar.klassen] // Copy array
    };

    document.getElementById('edit-leerjaar-naam').value = naam;
    document.getElementById('edit-leerjaar-titel').textContent = naam;
    renderEditLeerjaarKlassen();
    document.getElementById('edit-leerjaar-modal').style.display = 'flex';
}

function renderEditLeerjaarKlassen() {
    const container = document.getElementById('edit-leerjaar-klassen-lijst');
    container.innerHTML = editLeerjaarState.klassen.map(klas => {
        // Check if this class has any toewijzingen
        const hasToewijzingen = state.toewijzingen.some(t => t.blokjeId.includes(`-${klas}-`));
        const deleteDisabled = hasToewijzingen ? 'disabled' : '';
        const deleteTitle = hasToewijzingen ? 'Kan niet verwijderen: er zijn geselecteerde lessen' : 'Verwijderen';

        return `
            <div class="klas-edit-item">
                <span class="klas-naam">${escapeHtml(klas)}</span>
                ${hasToewijzingen ? '<span class="klas-status">🔒 In gebruik</span>' : ''}
                <button class="klas-rename" onclick="renameKlasInLeerjaar('${escapeHtml(klas)}')" title="Hernoemen">✏️</button>
                <button class="klas-delete" onclick="removeKlasFromLeerjaar('${escapeHtml(klas)}')" ${deleteDisabled} title="${deleteTitle}">🗑️</button>
            </div>
        `;
    }).join('');
}

function renameKlasInLeerjaar(oudeNaam) {
    const nieuweNaam = prompt(`Nieuwe naam voor klas '${oudeNaam}':`, oudeNaam);
    if (!nieuweNaam || nieuweNaam.trim() === '' || nieuweNaam.trim() === oudeNaam) return;

    const trimmed = nieuweNaam.trim();

    // Check for duplicates
    if (editLeerjaarState.klassen.includes(trimmed)) {
        alert(`Klas '${trimmed}' bestaat al in dit leerjaar.`);
        return;
    }

    // Update in editLeerjaarState
    const idx = editLeerjaarState.klassen.indexOf(oudeNaam);
    if (idx !== -1) {
        editLeerjaarState.klassen[idx] = trimmed;
    }

    // Update toewijzingen blokjeIds
    state.toewijzingen.forEach(t => {
        if (t.blokjeId.includes(`-${oudeNaam}-`)) {
            t.blokjeId = t.blokjeId.replace(`-${oudeNaam}-`, `-${trimmed}-`);
        }
    });

    // Update vakken klassen arrays
    state.vakken.forEach(vak => {
        if (vak.leerjaar === editLeerjaarState.naam && vak.klassen) {
            const klasIdx = vak.klassen.indexOf(oudeNaam);
            if (klasIdx !== -1) {
                vak.klassen[klasIdx] = trimmed;
            }
        }
    });

    // Update the actual leerjaar immediately
    const leerjaar = state.leerjaren.find(l => l.naam === editLeerjaarState.naam);
    if (leerjaar) {
        const ljIdx = leerjaar.klassen.indexOf(oudeNaam);
        if (ljIdx !== -1) {
            leerjaar.klassen[ljIdx] = trimmed;
        }
    }

    saveToLocalStorage();
    renderEditLeerjaarKlassen();
}
window.renameKlasInLeerjaar = renameKlasInLeerjaar;

function addKlasToLeerjaar() {
    const input = document.getElementById('edit-leerjaar-nieuwe-klas');
    const nieuweKlas = input.value.trim();

    if (!nieuweKlas) {
        alert('Voer een klasnaam in');
        return;
    }

    if (editLeerjaarState.klassen.includes(nieuweKlas)) {
        alert('Deze klas bestaat al');
        return;
    }

    editLeerjaarState.klassen.push(nieuweKlas);
    editLeerjaarState.klassen.sort();
    input.value = '';
    renderEditLeerjaarKlassen();
}

function removeKlasFromLeerjaar(klas) {
    // Double-check for toewijzingen
    const hasToewijzingen = state.toewijzingen.some(t => t.blokjeId.includes(`-${klas}-`));
    if (hasToewijzingen) {
        alert(`Kan '${klas}' niet verwijderen: er zijn nog geselecteerde lessen voor deze klas.`);
        return;
    }

    if (!confirm(`Klas '${klas}' verwijderen?`)) return;

    editLeerjaarState.klassen = editLeerjaarState.klassen.filter(k => k !== klas);
    renderEditLeerjaarKlassen();
}

function saveEditLeerjaar() {
    const leerjaar = state.leerjaren.find(l => l.naam === editLeerjaarState.naam);
    if (!leerjaar) return;

    leerjaar.klassen = [...editLeerjaarState.klassen];
    leerjaar.aantalKlassen = leerjaar.klassen.length;

    // Update vakken to include new klassen
    state.vakken.forEach(vak => {
        if (vak.leerjaar === leerjaar.naam) {
            vak.klassen = [...leerjaar.klassen];
        }
    });

    saveToLocalStorage();
    renderLeerjarenLijst();
    renderVakkenLijst();
    updateLeerjaarSelector();
    closeEditLeerjaarModal();
}

function closeEditLeerjaarModal() {
    document.getElementById('edit-leerjaar-modal').style.display = 'none';
    editLeerjaarState = { naam: '', klassen: [] };
}

function updateLeerjaarSelector() {
    const selector = document.getElementById('vak-leerjaar');
    if (!selector) return;
    selector.innerHTML = '<option value="">-- Selecteer leerjaar --</option>' +
        state.leerjaren.map(lj => `<option value="${escapeHtml(lj.naam)}">${escapeHtml(lj.naam)} (${lj.klassen.join(', ')})</option>`).join('');
}

function initBasisweken() {
    const vakFormCard = document.querySelector('#form-vak')?.closest('.form-card');

    // Function to update vak form state - no longer blocking since basisweken come from schooljaar settings
    function updateVakFormState() {
        // Basisweken are now managed via Admin page (schooljaar), so vak form is always enabled
        if (vakFormCard) {
            vakFormCard.classList.remove('disabled-form');
            vakFormCard.querySelector('.disabled-overlay')?.remove();
        }
    }

    // Load current values into inputs
    [1, 2, 3, 4].forEach(p => {
        const input = document.getElementById(`basisweken-p${p}`);
        if (input) {
            input.value = state.basisweken[p] || 8;
        }
    });

    // Update summary display
    function updateBasiswekenSummary() {
        const summary = document.getElementById('basisweken-summary');
        if (summary) {
            summary.textContent = `P1: ${state.basisweken[1]} | P2: ${state.basisweken[2]} | P3: ${state.basisweken[3]} | P4: ${state.basisweken[4]}`;
        }
    }
    updateBasiswekenSummary();

    // Initial state
    updateVakFormState();

    // Auto-save on input change
    function saveBasiswekenValues() {
        [1, 2, 3, 4].forEach(p => {
            const input = document.getElementById(`basisweken-p${p}`);
            state.basisweken[p] = parseInt(input.value) || 8;
        });
        state.basiswekenOpgeslagen = true;
        saveToLocalStorage();
        updateBasiswekenSummary();
        updateVakFormState();
    }

    // Add change listeners to all basisweken inputs
    [1, 2, 3, 4].forEach(p => {
        document.getElementById(`basisweken-p${p}`)?.addEventListener('change', saveBasiswekenValues);
    });

    // Mark as saved if values already exist
    if (state.basisweken[1] && state.basisweken[2] && state.basisweken[3] && state.basisweken[4]) {
        state.basiswekenOpgeslagen = true;
    }
}

// Toggle collapsible card
function toggleCollapsible(cardId) {
    const card = document.getElementById(cardId);
    if (card) {
        card.classList.toggle('collapsed');
    }
}
window.toggleCollapsible = toggleCollapsible;

// Toggle between Eenheden and Klokuren view
function toggleLesWeergave() {
    const toggle = document.getElementById('les-weergave-toggle');
    const showKlokuren = toggle?.checked;
    const container = document.getElementById('vakken-lijst');

    if (showKlokuren) {
        container?.classList.add('show-klokuren');
        container?.classList.remove('show-eenheden');
        document.getElementById('les-toggle-label-klok')?.classList.add('active');
        document.getElementById('les-toggle-label-eenh')?.classList.remove('active');
    } else {
        container?.classList.add('show-eenheden');
        container?.classList.remove('show-klokuren');
        document.getElementById('les-toggle-label-eenh')?.classList.add('active');
        document.getElementById('les-toggle-label-klok')?.classList.remove('active');
    }
}
window.toggleLesWeergave = toggleLesWeergave;

// Toggle to hide/show ontwikkelweken in Lessen grid
function toggleOntwikkelweken() {
    // Re-render the dashboard lessen grid with the filter applied
    renderDashboardLessen();
}
window.toggleOntwikkelweken = toggleOntwikkelweken;

// Initialize on page load
document.addEventListener('DOMContentLoaded', () => {
    const container = document.getElementById('vakken-lijst');
    container?.classList.add('show-eenheden');
    document.getElementById('les-toggle-label-eenh')?.classList.add('active');
});

// ============================================
// CURRICULUM (VAKKEN)
// ============================================

function initCurriculumForm() {
    const form = document.getElementById('form-vak');
    const basiswekenInputs = document.getElementById('basisweken-inputs');
    const ontwikkelwekenInputs = document.getElementById('ontwikkelweken-inputs');
    const vakTypeToggle = document.getElementById('vak-type-toggle');
    const vakTypeValue = document.getElementById('vak-type-value');
    const toggleLabels = document.querySelectorAll('.toggle-label');
    const eenhedenLabel = document.getElementById('eenheden-label');

    // Function to update toggle state
    function updateToggleState(isOntwikkelweken) {
        if (isOntwikkelweken) {
            basiswekenInputs.style.display = 'none';
            ontwikkelwekenInputs.style.display = '';
            vakTypeValue.value = 'ontwikkelweken';
            toggleLabels[0].classList.remove('active');
            toggleLabels[1].classList.add('active');
            if (eenhedenLabel) eenhedenLabel.textContent = 'Aantal eenheden per ontwikkelweek';
        } else {
            basiswekenInputs.style.display = '';
            ontwikkelwekenInputs.style.display = 'none';
            vakTypeValue.value = 'basisweken';
            toggleLabels[0].classList.add('active');
            toggleLabels[1].classList.remove('active');
            if (eenhedenLabel) eenhedenLabel.textContent = 'Aantal eenheden per basisweek';
        }
    }

    // Toggle switch change handler
    if (vakTypeToggle) {
        vakTypeToggle.addEventListener('change', () => {
            updateToggleState(vakTypeToggle.checked);
        });
    }

    // Clickable labels
    toggleLabels.forEach(label => {
        label.addEventListener('click', () => {
            const isOntwikkelweken = label.dataset.value === 'ontwikkelweken';
            vakTypeToggle.checked = isOntwikkelweken;
            updateToggleState(isOntwikkelweken);
        });
    });

    // Splitsbaar toggle handling
    const splitsbaarToggle = document.getElementById('vak-splitsbaar-toggle');
    const splitsbaarValue = document.getElementById('vak-splitsbaar-value');
    const splitsbaarLabels = document.querySelectorAll('.splitsbaar-label');
    const splitsbaarHint = document.getElementById('splitsbaar-hint');

    function updateSplitsbaarState(isNietSplitsbaar) {
        if (isNietSplitsbaar) {
            splitsbaarValue.value = 'false';
            splitsbaarLabels[0].classList.remove('active');
            splitsbaarLabels[1].classList.add('active');
            if (splitsbaarHint) splitsbaarHint.textContent = 'Wordt als geheel aan 1 teamlid gekoppeld';
        } else {
            splitsbaarValue.value = 'true';
            splitsbaarLabels[0].classList.add('active');
            splitsbaarLabels[1].classList.remove('active');
            if (splitsbaarHint) splitsbaarHint.textContent = 'Kan over meerdere teamleden worden verdeeld';
        }
    }

    if (splitsbaarToggle) {
        splitsbaarToggle.addEventListener('change', () => {
            updateSplitsbaarState(splitsbaarToggle.checked);
        });
    }

    splitsbaarLabels.forEach(label => {
        label.addEventListener('click', () => {
            const isNietSplitsbaar = label.dataset.value === 'niet-splitsbaar';
            splitsbaarToggle.checked = isNietSplitsbaar;
            updateSplitsbaarState(isNietSplitsbaar);
        });
    });

    form.addEventListener('submit', (e) => {
        e.preventDefault();

        const leerjaarNaam = document.getElementById('vak-leerjaar').value;
        const leerjaar = state.leerjaren.find(l => l.naam === leerjaarNaam);

        if (!leerjaar) {
            alert('Selecteer eerst een leerjaar!');
            return;
        }

        const vakType = document.getElementById('vak-type-value').value;

        const vak = {
            id: generateId(),
            leerjaar: leerjaarNaam,
            type: vakType,
            naam: document.getElementById('vak-naam').value.trim(),
            kleur: document.getElementById('vak-kleur').value,
            klassen: leerjaar.klassen,
            splitsbaar: document.getElementById('vak-splitsbaar-value').value === 'true',
            opslagfactor: !isNaN(parseInt(document.getElementById('vak-opslagfactor').value)) ? parseInt(document.getElementById('vak-opslagfactor').value) : 40
        };

        if (vakType === 'basisweken') {
            vak.periodes = {
                1: parseInt(document.getElementById('vak-p1').value) || 0,
                2: parseInt(document.getElementById('vak-p2').value) || 0,
                3: parseInt(document.getElementById('vak-p3').value) || 0,
                4: parseInt(document.getElementById('vak-p4').value) || 0
            };
        } else {
            vak.ontwikkelweken = {
                1: parseInt(document.getElementById('vak-ow1').value) || 0,
                2: parseInt(document.getElementById('vak-ow2').value) || 0,
                3: parseInt(document.getElementById('vak-ow3').value) || 0,
                4: parseInt(document.getElementById('vak-ow4').value) || 0,
                5: parseInt(document.getElementById('vak-ow5').value) || 0,
                6: parseInt(document.getElementById('vak-ow6').value) || 0,
                7: parseInt(document.getElementById('vak-ow7').value) || 0,
                8: parseInt(document.getElementById('vak-ow8').value) || 0
            };
        }

        state.vakken.push(vak);
        saveToLocalStorage();
        renderVakkenLijst();
        form.reset();
        document.getElementById('vak-kleur').value = getRandomColor();
        // Reset splitsbaar toggle
        document.getElementById('vak-splitsbaar-value').value = 'true';
        document.getElementById('vak-splitsbaar-toggle').checked = false;
        updateSplitsbaarState(false);
        document.getElementById('vak-opslagfactor').value = 40;
        // Reset to basisweken view
        basiswekenInputs.style.display = '';
        ontwikkelwekenInputs.style.display = 'none';
        vakTypeToggle.checked = false;
        updateToggleState(false);
    });

    document.querySelectorAll('.color-preset').forEach(btn => {
        btn.addEventListener('click', () => {
            document.getElementById('vak-kleur').value = btn.dataset.color;
        });
    });
}

function getRandomColor() {
    const colors = ['#4CAF50', '#2196F3', '#9C27B0', '#FF9800', '#E91E63', '#00BCD4', '#795548', '#607D8B'];
    return colors[Math.floor(Math.random() * colors.length)];
}

// ============================================
// TAKENBEHEER SETUP
// ============================================

function setupTakenbeheer() {
    // Weken per Periode form
    const wekenForm = document.getElementById('form-weken-periode');
    const taakFormCard = document.querySelector('#form-taak')?.closest('.form-card');

    // Function to update taak form state - no longer blocking since periodeweken always have default values
    function updateTaakFormState() {
        // Periodeweken have default values (10 per period), so taak form is always enabled
        if (taakFormCard) {
            taakFormCard.classList.remove('disabled-form');
            taakFormCard.querySelector('.disabled-overlay')?.remove();
        }
    }

    // Update summary display
    function updateWekenPeriodeSummary() {
        const summary = document.getElementById('weken-periode-summary');
        if (summary) {
            summary.textContent = `P1: ${state.wekenPerPeriode[1]} | P2: ${state.wekenPerPeriode[2]} | P3: ${state.wekenPerPeriode[3]} | P4: ${state.wekenPerPeriode[4]}`;
        }
    }
    updateWekenPeriodeSummary();

    if (wekenForm) {
        // Load current values
        document.getElementById('weken-p1').value = state.wekenPerPeriode[1] || 10;
        document.getElementById('weken-p2').value = state.wekenPerPeriode[2] || 10;
        document.getElementById('weken-p3').value = state.wekenPerPeriode[3] || 10;
        document.getElementById('weken-p4').value = state.wekenPerPeriode[4] || 10;

        // Auto-save on input change
        function saveWekenValues() {
            state.wekenPerPeriode[1] = parseInt(document.getElementById('weken-p1').value) || 10;
            state.wekenPerPeriode[2] = parseInt(document.getElementById('weken-p2').value) || 10;
            state.wekenPerPeriode[3] = parseInt(document.getElementById('weken-p3').value) || 10;
            state.wekenPerPeriode[4] = parseInt(document.getElementById('weken-p4').value) || 10;
            state.wekenOpgeslagen = true;
            saveToLocalStorage();
            updateTaakFormState();
            updateWekenPeriodeSummary();
        }

        // Add change listeners to all week inputs
        ['weken-p1', 'weken-p2', 'weken-p3', 'weken-p4'].forEach(id => {
            document.getElementById(id)?.addEventListener('change', saveWekenValues);
        });

        // Also save on initial load if values exist
        if (state.wekenPerPeriode[1] && state.wekenPerPeriode[2] && state.wekenPerPeriode[3] && state.wekenPerPeriode[4]) {
            state.wekenOpgeslagen = true;
        }
    }

    // Initial state
    updateTaakFormState();

    // Taak form
    const taakForm = document.getElementById('form-taak');
    const periodesContainer = document.getElementById('taak-periodes-container');

    if (taakForm) {
        // Toggle verdeling switch handling
        const verdelingToggle = document.getElementById('taak-verdeling-toggle');
        const verdelingValue = document.getElementById('taak-verdeling-value');
        const verdelingLabels = document.querySelectorAll('.taak-verdeling-label');
        const verdelingHint = document.getElementById('taak-verdeling-hint');

        function updateVerdelingState(isAfwijkend) {
            if (isAfwijkend) {
                verdelingValue.value = 'afwijkend';
                verdelingLabels[0].classList.remove('active');
                verdelingLabels[1].classList.add('active');
                periodesContainer.style.display = '';
                if (verdelingHint) verdelingHint.textContent = 'Vul uren per periode handmatig in';
            } else {
                verdelingValue.value = 'gelijk';
                verdelingLabels[0].classList.add('active');
                verdelingLabels[1].classList.remove('active');
                periodesContainer.style.display = 'none';
                if (verdelingHint) verdelingHint.textContent = 'Uren worden gespreid over alle periodes';
            }
        }

        if (verdelingToggle) {
            verdelingToggle.addEventListener('change', () => {
                updateVerdelingState(verdelingToggle.checked);
            });
        }

        verdelingLabels.forEach(label => {
            label.addEventListener('click', () => {
                const isAfwijkend = label.dataset.value === 'afwijkend';
                verdelingToggle.checked = isAfwijkend;
                updateVerdelingState(isAfwijkend);
            });
        });

        // Taak color presets
        document.querySelectorAll('.taak-color-presets .color-preset').forEach(btn => {
            btn.addEventListener('click', () => {
                document.getElementById('taak-kleur').value = btn.dataset.color;
            });
        });

        // Mutual exclusivity: voor iedereen <-> max docenten <-> exact docenten
        const voorIedereenCheck = document.getElementById('taak-voor-iedereen');
        const maxDocentenCheck = document.getElementById('taak-max-docenten-check');
        const maxDocentenContainer = document.getElementById('taak-max-docenten-container');
        const exactDocentenCheck = document.getElementById('taak-exact-docenten-check');
        const exactDocentenContainer = document.getElementById('taak-exact-docenten-container');

        voorIedereenCheck.addEventListener('change', () => {
            if (voorIedereenCheck.checked) {
                maxDocentenCheck.checked = false;
                maxDocentenContainer.style.display = 'none';
                exactDocentenCheck.checked = false;
                exactDocentenContainer.style.display = 'none';
            }
        });

        maxDocentenCheck.addEventListener('change', () => {
            if (maxDocentenCheck.checked) {
                voorIedereenCheck.checked = false;
                exactDocentenCheck.checked = false;
                exactDocentenContainer.style.display = 'none';
                maxDocentenContainer.style.display = 'block';
            } else {
                maxDocentenContainer.style.display = 'none';
            }
        });

        exactDocentenCheck.addEventListener('change', () => {
            if (exactDocentenCheck.checked) {
                voorIedereenCheck.checked = false;
                maxDocentenCheck.checked = false;
                maxDocentenContainer.style.display = 'none';
                exactDocentenContainer.style.display = 'block';
            } else {
                exactDocentenContainer.style.display = 'none';
            }
        });
        // Button click handler (instead of form submit to prevent navigation)
        document.getElementById('btn-taak-toevoegen')?.addEventListener('click', () => {
            const taakNaam = document.getElementById('taak-naam').value.trim();
            if (!taakNaam) {
                alert('Voer een taaknaam in');
                return;
            }

            const totaalUren = parseFloat(document.getElementById('taak-totaal-uren').value) || 0;
            const verdeling = document.getElementById('taak-verdeling-value').value;

            let urenPerPeriode;
            if (verdeling === 'gelijk') {
                // Verdelen over periodes op basis van weken per periode
                const totaalWeken = state.wekenPerPeriode[1] + state.wekenPerPeriode[2] +
                    state.wekenPerPeriode[3] + state.wekenPerPeriode[4];
                const urenPerWeek = totaalWeken > 0 ? totaalUren / totaalWeken : 0;
                urenPerPeriode = {
                    1: urenPerWeek * state.wekenPerPeriode[1],
                    2: urenPerWeek * state.wekenPerPeriode[2],
                    3: urenPerWeek * state.wekenPerPeriode[3],
                    4: urenPerWeek * state.wekenPerPeriode[4]
                };
            } else {
                // Afwijkend: gebruik handmatige invoer
                const p1 = parseFloat(document.getElementById('taak-p1').value) || 0;
                const p2 = parseFloat(document.getElementById('taak-p2').value) || 0;
                const p3 = parseFloat(document.getElementById('taak-p3').value) || 0;
                const p4 = parseFloat(document.getElementById('taak-p4').value) || 0;
                const somPeriodes = p1 + p2 + p3 + p4;

                if (somPeriodes !== totaalUren) {
                    alert(`De som van de periodes (${somPeriodes}) moet exact gelijk zijn aan het totaal aantal uren (${totaalUren}).`);
                    return;
                }

                urenPerPeriode = { 1: p1, 2: p2, 3: p3, 4: p4 };
            }

            const taak = {
                id: generateId(),
                naam: taakNaam,
                kleur: document.getElementById('taak-kleur').value || '#6366f1',
                totaalUren: totaalUren,
                urenPerPeriode: urenPerPeriode,
                verdeling: verdeling,
                naarRato: document.getElementById('taak-naar-rato').checked,
                voorIedereen: document.getElementById('taak-voor-iedereen').checked,
                maxDocenten: document.getElementById('taak-max-docenten-check').checked
                    ? parseInt(document.getElementById('taak-max-docenten').value) || 1
                    : null,
                exactDocenten: document.getElementById('taak-exact-docenten-check').checked
                    ? parseInt(document.getElementById('taak-exact-docenten').value) || 1
                    : null
            };

            state.taken.push(taak);

            // Als taak voor iedereen, voeg toe aan alle docenten
            if (taak.voorIedereen) {
                state.docenten.forEach(docent => {
                    state.docentTaken.push({
                        docentId: docent.id,
                        taakId: taak.id,
                        periodes: { ...taak.urenPerPeriode }
                    });
                });
            }

            saveToLocalStorage();
            renderTakenLijst();
            taakForm.reset();
            periodesContainer.style.display = 'none';
            document.getElementById('taak-max-docenten-container').style.display = 'none';
        });
    }
}

function renderTakenLijst() {
    const container = document.getElementById('taken-lijst');
    if (!container) return;

    if (state.taken.length === 0) {
        container.innerHTML = '<p class="empty-state">Nog geen taken aangemaakt.</p>';
        return;
    }

    // Sort tasks alphabetically
    const sortedTaken = [...state.taken].sort((a, b) => a.naam.localeCompare(b.naam, 'nl'));

    container.innerHTML = sortedTaken.map(taak => {
        const urenPerPeriode = taak.urenPerPeriode || { 1: 0, 2: 0, 3: 0, 4: 0 };
        const totaalUren = Object.values(urenPerPeriode).reduce((a, b) => a + b, 0);
        const kleur = taak.kleur || '#6366f1';

        // Determine docenten constraint text (using same styling as Taken)
        const constraints = [];
        if (taak.voorIedereen) {
            constraints.push('voor alle teamleden');
        } else if (taak.exactDocenten) {
            constraints.push(`exact ${taak.exactDocenten} ${taak.exactDocenten === 1 ? 'teamlid' : 'teamleden'}`);
        } else if (taak.maxDocenten) {
            constraints.push(`max ${taak.maxDocenten} ${taak.maxDocenten === 1 ? 'teamlid' : 'teamleden'}`);
        }
        if (taak.naarRato) {
            constraints.push('naar rato');
        }
        const docentenConstraint = constraints.length > 0
            ? `<span class="max-docenten-info">(${constraints.join('; ')})</span>`
            : '';

        return `
            <div class="vak-item taak-item" style="border-left-color: ${kleur}">
                <div class="taak-doc-icon" style="background: ${kleur}">
                    <div class="taak-doc-fold"></div>
                    <div class="taak-doc-lines">
                        <span></span><span></span><span></span>
                    </div>
                </div>
                <div class="vak-info">
                    <div class="vak-naam">${taak.naam} ${docentenConstraint}</div>
                    <div class="vak-details">⏱️ ${totaalUren.toFixed(1)}u totaal <span class="vak-periodes-inline">P1: ${urenPerPeriode[1].toFixed(1)} • P2: ${urenPerPeriode[2].toFixed(1)} • P3: ${urenPerPeriode[3].toFixed(1)} • P4: ${urenPerPeriode[4].toFixed(1)}</span></div>
                </div>
                <div class="vak-actions">
                    <button onclick="editTaak('${taak.id}')" title="Bewerken">✏️</button>
                    <button onclick="deleteTaak('${taak.id}')" title="Verwijderen">🗑️</button>
                </div>
            </div>
        `;
    }).join('');
}

function deleteTaak(taakId) {
    if (!confirm('Weet je zeker dat je deze taak wilt verwijderen?')) return;
    state.taken = state.taken.filter(t => t.id !== taakId);
    state.docentTaken = state.docentTaken.filter(dt => dt.taakId !== taakId);
    saveToLocalStorage();
    renderTakenLijst();
}

function editTaak(taakId) {
    const taak = state.taken.find(t => t.id === taakId);
    if (!taak) return;

    // Fill form with taak data
    document.getElementById('edit-taak-id').value = taak.id;
    document.getElementById('edit-taak-naam').value = taak.naam;
    document.getElementById('edit-taak-kleur').value = taak.kleur || '#6366f1';
    document.getElementById('edit-taak-totaal-uren').value = (taak.totaalUren || 0).toFixed(1);
    document.getElementById('edit-taak-naar-rato').checked = taak.naarRato || false;
    document.getElementById('edit-taak-voor-iedereen').checked = taak.voorIedereen;

    // Max docenten
    const hasMaxDocenten = taak.maxDocenten !== null && taak.maxDocenten !== undefined;
    document.getElementById('edit-taak-max-docenten-check').checked = hasMaxDocenten;
    document.getElementById('edit-taak-max-docenten-container').style.display = hasMaxDocenten ? 'block' : 'none';
    document.getElementById('edit-taak-max-docenten').value = taak.maxDocenten || 1;

    // Exact docenten
    const hasExactDocenten = taak.exactDocenten !== null && taak.exactDocenten !== undefined;
    document.getElementById('edit-taak-exact-docenten-check').checked = hasExactDocenten;
    document.getElementById('edit-taak-exact-docenten-container').style.display = hasExactDocenten ? 'block' : 'none';
    document.getElementById('edit-taak-exact-docenten').value = taak.exactDocenten || 1;

    // Get stored verdeling type (default to 'gelijk' for backward compatibility)
    const isAfwijkend = taak.verdeling === 'afwijkend';

    // Set toggle state
    document.getElementById('edit-taak-verdeling-toggle').checked = isAfwijkend;
    document.getElementById('edit-taak-verdeling-value').value = isAfwijkend ? 'afwijkend' : 'gelijk';

    // Update toggle labels
    const editVerdelingLabels = document.querySelectorAll('.edit-taak-verdeling-label');
    editVerdelingLabels[0].classList.toggle('active', !isAfwijkend);
    editVerdelingLabels[1].classList.toggle('active', isAfwijkend);

    // Update hint text
    const editVerdelingHint = document.getElementById('edit-taak-verdeling-hint');
    if (editVerdelingHint) {
        editVerdelingHint.textContent = isAfwijkend ? 'Vul uren per periode handmatig in' : 'Uren worden gespreid over alle periodes';
    }

    // Show/hide periodes container
    document.getElementById('edit-taak-periodes-container').style.display = isAfwijkend ? 'block' : 'none';

    // Fill periode values with 1 decimal
    document.getElementById('edit-taak-p1').value = (taak.urenPerPeriode[1] || 0).toFixed(1);
    document.getElementById('edit-taak-p2').value = (taak.urenPerPeriode[2] || 0).toFixed(1);
    document.getElementById('edit-taak-p3').value = (taak.urenPerPeriode[3] || 0).toFixed(1);
    document.getElementById('edit-taak-p4').value = (taak.urenPerPeriode[4] || 0).toFixed(1);

    // Show modal
    document.getElementById('edit-taak-modal').style.display = 'flex';
}

function closeEditTaakModal() {
    document.getElementById('edit-taak-modal').style.display = 'none';
}

function saveEditTaak() {
    const taakId = document.getElementById('edit-taak-id').value;
    const taak = state.taken.find(t => t.id === taakId);
    if (!taak) return;

    const totaalUren = parseFloat(document.getElementById('edit-taak-totaal-uren').value) || 0;
    const verdeling = document.getElementById('edit-taak-verdeling-value').value;

    let urenPerPeriode;
    if (verdeling === 'gelijk') {
        const totaalWeken = state.wekenPerPeriode[1] + state.wekenPerPeriode[2] +
            state.wekenPerPeriode[3] + state.wekenPerPeriode[4];
        const urenPerWeek = totaalWeken > 0 ? totaalUren / totaalWeken : 0;
        urenPerPeriode = {
            1: urenPerWeek * state.wekenPerPeriode[1],
            2: urenPerWeek * state.wekenPerPeriode[2],
            3: urenPerWeek * state.wekenPerPeriode[3],
            4: urenPerWeek * state.wekenPerPeriode[4]
        };
    } else {
        const p1 = parseFloat(document.getElementById('edit-taak-p1').value) || 0;
        const p2 = parseFloat(document.getElementById('edit-taak-p2').value) || 0;
        const p3 = parseFloat(document.getElementById('edit-taak-p3').value) || 0;
        const p4 = parseFloat(document.getElementById('edit-taak-p4').value) || 0;
        const somPeriodes = p1 + p2 + p3 + p4;

        if (Math.abs(somPeriodes - totaalUren) > 0.01) {
            alert(`De som van de periodes (${somPeriodes.toFixed(1)}) moet gelijk zijn aan het totaal (${totaalUren.toFixed(1)}).`);
            // Reopen modal to let user fix
            document.getElementById('edit-taak-modal').style.display = 'flex';
            return;
        }
        urenPerPeriode = { 1: p1, 2: p2, 3: p3, 4: p4 };
    }

    // Update taak properties
    taak.naam = document.getElementById('edit-taak-naam').value.trim();
    taak.kleur = document.getElementById('edit-taak-kleur').value;
    taak.totaalUren = totaalUren;
    taak.urenPerPeriode = urenPerPeriode;
    taak.verdeling = verdeling;
    taak.naarRato = document.getElementById('edit-taak-naar-rato').checked;
    taak.voorIedereen = document.getElementById('edit-taak-voor-iedereen').checked;
    taak.maxDocenten = document.getElementById('edit-taak-max-docenten-check').checked
        ? parseInt(document.getElementById('edit-taak-max-docenten').value) || 1
        : null;
    taak.exactDocenten = document.getElementById('edit-taak-exact-docenten-check').checked
        ? parseInt(document.getElementById('edit-taak-exact-docenten').value) || 1
        : null;

    saveToLocalStorage();
    renderTakenLijst();
}

function initEditTaakForm() {
    const form = document.getElementById('form-edit-taak');
    if (!form) return;

    // Toggle verdeling switch handling
    const editVerdelingToggle = document.getElementById('edit-taak-verdeling-toggle');
    const editVerdelingValue = document.getElementById('edit-taak-verdeling-value');
    const editVerdelingLabels = document.querySelectorAll('.edit-taak-verdeling-label');
    const editVerdelingHint = document.getElementById('edit-taak-verdeling-hint');
    const editPeriodesContainer = document.getElementById('edit-taak-periodes-container');

    function updateEditTaakVerdelingState(isAfwijkend) {
        if (isAfwijkend) {
            editVerdelingValue.value = 'afwijkend';
            editVerdelingLabels[0].classList.remove('active');
            editVerdelingLabels[1].classList.add('active');
            editPeriodesContainer.style.display = 'block';
            if (editVerdelingHint) editVerdelingHint.textContent = 'Vul uren per periode handmatig in';
        } else {
            editVerdelingValue.value = 'gelijk';
            editVerdelingLabels[0].classList.add('active');
            editVerdelingLabels[1].classList.remove('active');
            editPeriodesContainer.style.display = 'none';
            if (editVerdelingHint) editVerdelingHint.textContent = 'Uren worden gespreid over alle periodes';
        }
    }

    if (editVerdelingToggle) {
        editVerdelingToggle.addEventListener('change', () => {
            updateEditTaakVerdelingState(editVerdelingToggle.checked);
        });
    }

    editVerdelingLabels.forEach(label => {
        label.addEventListener('click', () => {
            const isAfwijkend = label.dataset.value === 'afwijkend';
            editVerdelingToggle.checked = isAfwijkend;
            updateEditTaakVerdelingState(isAfwijkend);
        });
    });

    // Mutual exclusivity: voor iedereen <-> max docenten <-> exact docenten
    const voorIedereenCheck = document.getElementById('edit-taak-voor-iedereen');
    const maxDocentenCheck = document.getElementById('edit-taak-max-docenten-check');
    const maxDocentenContainer = document.getElementById('edit-taak-max-docenten-container');
    const exactDocentenCheck = document.getElementById('edit-taak-exact-docenten-check');
    const exactDocentenContainer = document.getElementById('edit-taak-exact-docenten-container');

    voorIedereenCheck.addEventListener('change', () => {
        if (voorIedereenCheck.checked) {
            maxDocentenCheck.checked = false;
            maxDocentenContainer.style.display = 'none';
            exactDocentenCheck.checked = false;
            exactDocentenContainer.style.display = 'none';
        }
    });

    maxDocentenCheck.addEventListener('change', () => {
        if (maxDocentenCheck.checked) {
            voorIedereenCheck.checked = false;
            exactDocentenCheck.checked = false;
            exactDocentenContainer.style.display = 'none';
            maxDocentenContainer.style.display = 'block';
        } else {
            maxDocentenContainer.style.display = 'none';
        }
    });

    exactDocentenCheck.addEventListener('change', () => {
        if (exactDocentenCheck.checked) {
            voorIedereenCheck.checked = false;
            maxDocentenCheck.checked = false;
            maxDocentenContainer.style.display = 'none';
            exactDocentenContainer.style.display = 'block';
        } else {
            exactDocentenContainer.style.display = 'none';
        }
    });

    // Form submit handler
    form.addEventListener('submit', (e) => {
        e.preventDefault();

        const taakId = document.getElementById('edit-taak-id').value;
        const taak = state.taken.find(t => t.id === taakId);
        if (!taak) return;

        const totaalUren = parseFloat(document.getElementById('edit-taak-totaal-uren').value) || 0;
        const verdeling = document.querySelector('input[name="edit-taak-verdeling"]:checked').value;

        let urenPerPeriode;
        if (verdeling === 'gelijk') {
            const totaalWeken = state.wekenPerPeriode[1] + state.wekenPerPeriode[2] +
                state.wekenPerPeriode[3] + state.wekenPerPeriode[4];
            const urenPerWeek = totaalWeken > 0 ? totaalUren / totaalWeken : 0;
            urenPerPeriode = {
                1: urenPerWeek * state.wekenPerPeriode[1],
                2: urenPerWeek * state.wekenPerPeriode[2],
                3: urenPerWeek * state.wekenPerPeriode[3],
                4: urenPerWeek * state.wekenPerPeriode[4]
            };
        } else {
            const p1 = parseFloat(document.getElementById('edit-taak-p1').value) || 0;
            const p2 = parseFloat(document.getElementById('edit-taak-p2').value) || 0;
            const p3 = parseFloat(document.getElementById('edit-taak-p3').value) || 0;
            const p4 = parseFloat(document.getElementById('edit-taak-p4').value) || 0;
            const somPeriodes = p1 + p2 + p3 + p4;

            if (Math.abs(somPeriodes - totaalUren) > 0.01) {
                alert(`De som van de periodes (${somPeriodes.toFixed(1)}) moet gelijk zijn aan het totaal (${totaalUren.toFixed(1)}).`);
                return;
            }
            urenPerPeriode = { 1: p1, 2: p2, 3: p3, 4: p4 };
        }

        // Update taak properties
        taak.naam = document.getElementById('edit-taak-naam').value.trim();
        taak.kleur = document.getElementById('edit-taak-kleur').value;
        taak.totaalUren = totaalUren;
        taak.urenPerPeriode = urenPerPeriode;
        taak.voorIedereen = document.getElementById('edit-taak-voor-iedereen').checked;
        taak.maxDocenten = document.getElementById('edit-taak-max-docenten-check').checked
            ? parseInt(document.getElementById('edit-taak-max-docenten').value) || 1
            : null;

        saveToLocalStorage();
        renderTakenLijst();
        closeEditTaakModal();
    });
}


function renderVakkenLijst() {
    const container = document.getElementById('vakken-lijst');

    if (state.vakken.length === 0) {
        container.innerHTML = '<p class="empty-state">Stel eerst leerjaren in en voeg dan vakken toe.</p>';
        return;
    }

    // Filter out any legacy vakken without leerjaar
    const vakkenMetLeerjaar = state.vakken.filter(v => v.leerjaar !== undefined);

    if (vakkenMetLeerjaar.length === 0) {
        container.innerHTML = '<p class="empty-state">Stel eerst leerjaren in en voeg dan vakken toe.</p>';
        return;
    }

    // Group by leerjaar (now using naam as string key)
    const grouped = {};
    vakkenMetLeerjaar.forEach(vak => {
        const lj = vak.leerjaar || '';
        if (!grouped[lj]) grouped[lj] = [];
        grouped[lj].push(vak);
    });

    // Sort leerjaren alphabetically by naam
    const leerjaarNamen = Object.keys(grouped).sort((a, b) => a.localeCompare(b, 'nl'));

    container.innerHTML = leerjaarNamen.map(naam => {
        const leerjaar = state.leerjaren.find(l => l.naam === naam);
        const vakken = grouped[naam] || [];

        // Sort helper: get max units per week for a vak (highest value in any period)
        const getMaxUnitsPerWeek = (vak) => {
            let max = 0;
            if (vak.type !== 'ontwikkelweken' && vak.periodes) {
                for (let p = 1; p <= 4; p++) max = Math.max(max, vak.periodes[p] || 0);
            } else if (vak.type === 'ontwikkelweken' && vak.ontwikkelweken) {
                for (let ow = 1; ow <= 8; ow++) max = Math.max(max, vak.ontwikkelweken[ow] || 0);
            }
            return max;
        };

        // Sort: most units per week first, then alphabetically
        const sortVakken = (a, b) => {
            const unitsA = getMaxUnitsPerWeek(a);
            const unitsB = getMaxUnitsPerWeek(b);
            if (unitsB !== unitsA) return unitsB - unitsA;
            return (a.naam || '').localeCompare(b.naam || '', 'nl');
        };

        const basisVakken = vakken.filter(v => v.type !== 'ontwikkelweken').sort(sortVakken);
        const owVakken = vakken.filter(v => v.type === 'ontwikkelweken').sort(sortVakken);

        // Calculate BOT uren voor basisweken: eenheden × 0.5 × weken per periode
        let basisBOT = 0;
        basisVakken.forEach(vak => {
            if (vak.periodes) {
                for (let p = 1; p <= 4; p++) {
                    const eenheden = vak.periodes[p] || 0;
                    const weken = state.basisweken[p] || 8;
                    basisBOT += eenheden * 0.5 * weken;
                }
            }
        });

        // Calculate BOT uren voor ontwikkelweken: eenheden × 0.5
        let owBOT = 0;
        owVakken.forEach(vak => {
            if (vak.ontwikkelweken) {
                for (let ow = 1; ow <= 8; ow++) {
                    const eenheden = vak.ontwikkelweken[ow] || 0;
                    owBOT += eenheden * 0.5;
                }
            }
        });

        const totalBOT = basisBOT + owBOT;
        const klassenList = leerjaar ? leerjaar.klassen.join(', ') : '';

        // Build basisweken table header - with Les basisweken as name
        let basisHeader = '<th class="les-tabel-naam">📚 Lessen basisweken</th>';
        for (let p = 1; p <= 4; p++) {
            const weken = state.basisweken[p] || 8;
            basisHeader += `<th class="les-tabel-periode les-col-eenh" colspan="2">P${p} <span class="les-weken">(${weken}w)</span></th>`;
            basisHeader += `<th class="les-tabel-periode les-col-klok" colspan="2">P${p} <span class="les-weken">(${weken}w)</span></th>`;
        }
        basisHeader += '<th class="les-tabel-totaal les-col-eenh">Totaal</th>';
        basisHeader += '<th class="les-tabel-totaal les-col-klok">Totaal</th>';
        basisHeader += '<th class="les-tabel-acties"></th>';

        // Build ontwikkelweken table header - with Les ontwikkelweken as name
        let owHeader = '<th class="les-tabel-naam">⭐ Lessen ontwikkelweken</th>';
        for (let ow = 1; ow <= 8; ow++) {
            owHeader += `<th class="les-tabel-periode les-col-eenh">OW${ow}</th>`;
            owHeader += `<th class="les-tabel-periode les-col-klok">OW${ow}</th>`;
        }
        owHeader += '<th class="les-tabel-totaal les-col-eenh">Totaal</th>';
        owHeader += '<th class="les-tabel-totaal les-col-klok">Totaal</th>';
        owHeader += '<th class="les-tabel-acties"></th>';

        // Sub-header for basis (per week / totaal)
        let basisSubHeader = '<th></th>';
        for (let p = 1; p <= 4; p++) {
            basisSubHeader += '<th class="les-sub-header les-col-eenh">/wk</th><th class="les-sub-header les-col-eenh">tot</th>';
            basisSubHeader += '<th class="les-sub-header les-col-klok">/wk</th><th class="les-sub-header les-col-klok">tot</th>';
        }
        basisSubHeader += '<th class="les-sub-header les-col-eenh">E</th>';
        basisSubHeader += '<th class="les-sub-header les-col-klok">K</th>';
        basisSubHeader += '<th></th>';

        // Sub-header for OW
        let owSubHeader = '<th></th>';
        for (let ow = 1; ow <= 8; ow++) {
            owSubHeader += '<th class="les-sub-header les-col-eenh">E</th>';
            owSubHeader += '<th class="les-sub-header les-col-klok">K</th>';
        }
        owSubHeader += '<th class="les-sub-header les-col-eenh">E</th>';
        owSubHeader += '<th class="les-sub-header les-col-klok">K</th>';
        owSubHeader += '<th></th>';

        // Calculate totals for footer - basisweken
        let basisTotals = { totalE: 0, totalK: 0, periodes: {} };
        for (let p = 1; p <= 4; p++) {
            basisTotals.periodes[p] = { e: 0, et: 0, k: 0, kt: 0 };
        }
        basisVakken.forEach(vak => {
            if (vak.periodes) {
                for (let p = 1; p <= 4; p++) {
                    const eenheden = vak.periodes[p] || 0;
                    const weken = state.basisweken[p] || 8;
                    basisTotals.periodes[p].e += eenheden;
                    basisTotals.periodes[p].et += eenheden * weken;
                    basisTotals.periodes[p].k += eenheden * 0.5;
                    basisTotals.periodes[p].kt += eenheden * 0.5 * weken;
                    basisTotals.totalE += eenheden * weken;
                    basisTotals.totalK += eenheden * 0.5 * weken;
                }
            }
        });

        // Calculate totals for footer - ontwikkelweken
        let owTotals = { totalE: 0, totalK: 0, weken: {} };
        for (let ow = 1; ow <= 8; ow++) {
            owTotals.weken[ow] = { e: 0, k: 0 };
        }
        owVakken.forEach(vak => {
            if (vak.ontwikkelweken) {
                for (let ow = 1; ow <= 8; ow++) {
                    const eenheden = vak.ontwikkelweken[ow] || 0;
                    owTotals.weken[ow].e += eenheden;
                    owTotals.weken[ow].k += eenheden * 0.5;
                    owTotals.totalE += eenheden;
                    owTotals.totalK += eenheden * 0.5;
                }
            }
        });

        // Build footer rows with toggle classes
        let basisFooter = `<td class="les-tabel-footer-naam">Totaal</td>`;
        for (let p = 1; p <= 4; p++) {
            const pt = basisTotals.periodes[p];
            basisFooter += `<td class="les-cel-footer les-col-eenh">${pt.e}</td><td class="les-cel-footer les-cel-tot les-col-eenh">${pt.et}</td>`;
            basisFooter += `<td class="les-cel-footer les-col-klok">${pt.k.toFixed(1)}</td><td class="les-cel-footer les-cel-tot les-col-klok">${pt.kt.toFixed(1)}</td>`;
        }
        basisFooter += `<td class="les-cel-footer les-cel-totaal les-col-eenh">${basisTotals.totalE}</td>`;
        basisFooter += `<td class="les-cel-footer les-cel-totaal les-col-klok">${basisTotals.totalK.toFixed(1)}</td>`;
        basisFooter += '<td></td>';

        let owFooter = `<td class="les-tabel-footer-naam">Totaal</td>`;
        for (let ow = 1; ow <= 8; ow++) {
            const wt = owTotals.weken[ow];
            owFooter += `<td class="les-cel-footer les-col-eenh">${wt.e}</td>`;
            owFooter += `<td class="les-cel-footer les-col-klok">${wt.k.toFixed(1)}</td>`;
        }
        owFooter += `<td class="les-cel-footer les-cel-totaal les-col-eenh">${owTotals.totalE}</td>`;
        owFooter += `<td class="les-cel-footer les-cel-totaal les-col-klok">${owTotals.totalK.toFixed(1)}</td>`;
        owFooter += '<td></td>';

        // Calculate combined totals for BOT totaal row
        const combinedTotalE = basisTotals.totalE + owTotals.totalE;
        const combinedTotalK = basisTotals.totalK + owTotals.totalK;

        return `
            <div class="leerjaar-group">
                <div class="leerjaar-group-header">
                    <h4>🎓 ${escapeHtml(naam)}</h4>
                    <span class="leerjaar-klassen-badge">${klassenList}</span>
                </div>
                ${basisVakken.length > 0 ? `
                    <table class="les-tabel">
                        <thead>
                            <tr>${basisHeader}</tr>
                        </thead>
                        <tbody>
                            ${basisVakken.map(vak => renderVakTableRow(vak, 'basis')).join('')}
                        </tbody>
                        <tfoot>
                            <tr class="les-tabel-footer-row">${basisFooter}</tr>
                        </tfoot>
                    </table>
                ` : ''}
                ${owVakken.length > 0 ? `
                    <table class="les-tabel les-tabel-ow">
                        <thead>
                            <tr>${owHeader}</tr>
                        </thead>
                        <tbody>
                            ${owVakken.map(vak => renderVakTableRow(vak, 'ow')).join('')}
                        </tbody>
                        <tfoot>
                            <tr class="les-tabel-footer-row">${owFooter}</tr>
                        </tfoot>
                    </table>
                ` : ''}
                <div class="leerjaar-bot-totaal">
                    <span class="bot-totaal-label">BOT totaal per klas ${escapeHtml(naam)}:</span>
                    <span class="bot-totaal-value les-col-eenh">${combinedTotalE} eenheden</span>
                    <span class="bot-totaal-value les-col-klok">${combinedTotalK.toFixed(1)} klokuren</span>
                </div>
            </div>
        `;
    }).join('');
}

function renderVakTableRow(vak, type) {
    const opslagfactor = (vak.opslagfactor !== undefined) ? vak.opslagfactor : 40;
    const splitsbaar = vak.splitsbaar !== false;

    let periodeCells = '';
    let totalE = 0;
    let totalK = 0;

    if (type === 'ow' && vak.ontwikkelweken) {
        const ow = vak.ontwikkelweken;
        for (let i = 1; i <= 8; i++) {
            const eenheden = ow[i] || 0;
            const klokuren = eenheden * 0.5;
            totalE += eenheden;
            totalK += klokuren;
            periodeCells += `<td class="les-cel-eenh les-col-eenh">${eenheden}</td>`;
            periodeCells += `<td class="les-cel-klok les-col-klok">${klokuren.toFixed(1)}</td>`;
        }
    } else if (vak.periodes) {
        const p = vak.periodes;
        for (let i = 1; i <= 4; i++) {
            const eenheden = p[i] || 0;
            const weken = state.basisweken[i] || 8;
            const eenhedenTotaal = eenheden * weken;
            const klokuren = eenheden * 0.5;
            const klokurenTotaal = klokuren * weken;
            totalE += eenhedenTotaal;
            totalK += klokurenTotaal;
            periodeCells += `<td class="les-cel-eenh les-col-eenh">${eenheden}</td><td class="les-cel-tot les-col-eenh">${eenhedenTotaal}</td>`;
            periodeCells += `<td class="les-cel-klok les-col-klok">${klokuren.toFixed(1)}</td><td class="les-cel-tot les-col-klok">${klokurenTotaal.toFixed(1)}</td>`;
        }
    }

    return `
        <tr class="les-tabel-row">
            <td class="les-tabel-naam-cel">
                <span class="les-kleur-dot" style="background: ${vak.kleur}"></span>
                <span class="les-naam">${escapeHtml(vak.naam)}</span>
                <span class="max-docenten-info">(VZNZ ${opslagfactor}%; ${splitsbaar ? '✂️' : '🔒'})</span>
            </td>
            ${periodeCells}
            <td class="les-cel-totaal les-col-eenh">${totalE}</td>
            <td class="les-cel-totaal les-col-klok">${totalK.toFixed(1)}</td>
            <td class="les-tabel-acties-cel">
                <button onclick="editVak('${vak.id}')" title="Bewerken">✏️</button>
                <button onclick="deleteVak('${vak.id}')" title="Verwijderen">🗑️</button>
            </td>
        </tr>
    `;
}

// Keep old function for backwards compatibility if needed elsewhere
function renderVakItem(vak) {
    return renderVakTableRow(vak, vak.type === 'ontwikkelweken' ? 'ow' : 'basis');
}

// Export lessen to Excel (klokuren)
function exportLessenToExcel() {
    if (state.leerjaren.length === 0 || state.vakken.length === 0) {
        alert('Er zijn geen lessen om te exporteren.');
        return;
    }

    const wb = XLSX.utils.book_new();

    // Sort leerjaren alphabetically
    const sortedLeerjaren = [...state.leerjaren].sort((a, b) => a.naam.localeCompare(b.naam, 'nl'));

    // Sort helper: get max units per week for a vak
    const getMaxUnitsPerWeek = (vak) => {
        let max = 0;
        if (vak.type !== 'ontwikkelweken' && vak.periodes) {
            for (let p = 1; p <= 4; p++) max = Math.max(max, vak.periodes[p] || 0);
        } else if (vak.type === 'ontwikkelweken' && vak.ontwikkelweken) {
            for (let ow = 1; ow <= 8; ow++) max = Math.max(max, vak.ontwikkelweken[ow] || 0);
        }
        return max;
    };

    const sortVakken = (a, b) => {
        const unitsA = getMaxUnitsPerWeek(a);
        const unitsB = getMaxUnitsPerWeek(b);
        if (unitsB !== unitsA) return unitsB - unitsA;
        return (a.naam || '').localeCompare(b.naam || '', 'nl');
    };

    sortedLeerjaren.forEach(leerjaar => {
        const leerjaarVakken = state.vakken.filter(v => v.leerjaar === leerjaar.naam);
        const basisVakken = leerjaarVakken.filter(v => v.type !== 'ontwikkelweken').sort(sortVakken);
        const owVakken = leerjaarVakken.filter(v => v.type === 'ontwikkelweken').sort(sortVakken);

        const rows = [];

        // === BASISWEKEN SECTION ===
        if (basisVakken.length > 0) {
            // Header row
            const headerRow = ['Lessen basisweken'];
            for (let p = 1; p <= 4; p++) {
                const weken = state.basisweken[p] || 8;
                headerRow.push(`P${p} /wk (${weken}w)`);
                headerRow.push(`P${p} totaal`);
            }
            headerRow.push('Totaal');
            rows.push(headerRow);

            // Data rows
            let totals = { periodes: {}, total: 0 };
            for (let p = 1; p <= 4; p++) totals.periodes[p] = { perWeek: 0, totaal: 0 };

            basisVakken.forEach(vak => {
                const row = [vak.naam];
                let vakTotal = 0;
                for (let p = 1; p <= 4; p++) {
                    const eenheden = (vak.periodes && vak.periodes[p]) || 0;
                    const weken = state.basisweken[p] || 8;
                    const klokurenPerWeek = eenheden * 0.5;
                    const klokurenTotaal = klokurenPerWeek * weken;
                    row.push(klokurenPerWeek);
                    row.push(klokurenTotaal);
                    totals.periodes[p].perWeek += klokurenPerWeek;
                    totals.periodes[p].totaal += klokurenTotaal;
                    vakTotal += klokurenTotaal;
                }
                row.push(vakTotal);
                totals.total += vakTotal;
                rows.push(row);
            });

            // Totals row
            const totalRow = ['Totaal'];
            for (let p = 1; p <= 4; p++) {
                totalRow.push(totals.periodes[p].perWeek);
                totalRow.push(totals.periodes[p].totaal);
            }
            totalRow.push(totals.total);
            rows.push(totalRow);
        }

        // === ONTWIKKELWEKEN SECTION ===
        if (owVakken.length > 0) {
            // Empty row separator
            if (basisVakken.length > 0) rows.push([]);

            // Header row
            const owHeaderRow = ['Lessen ontwikkelweken'];
            for (let ow = 1; ow <= 8; ow++) {
                owHeaderRow.push(`OW${ow}`);
            }
            owHeaderRow.push('Totaal');
            rows.push(owHeaderRow);

            // Data rows
            let owTotals = { weken: {}, total: 0 };
            for (let ow = 1; ow <= 8; ow++) owTotals.weken[ow] = 0;

            owVakken.forEach(vak => {
                const row = [vak.naam];
                let vakTotal = 0;
                for (let ow = 1; ow <= 8; ow++) {
                    const eenheden = (vak.ontwikkelweken && vak.ontwikkelweken[ow]) || 0;
                    const klokuren = eenheden * 0.5;
                    row.push(klokuren);
                    owTotals.weken[ow] += klokuren;
                    vakTotal += klokuren;
                }
                row.push(vakTotal);
                owTotals.total += vakTotal;
                rows.push(row);
            });

            // Totals row
            const owTotalRow = ['Totaal'];
            for (let ow = 1; ow <= 8; ow++) {
                owTotalRow.push(owTotals.weken[ow]);
            }
            owTotalRow.push(owTotals.total);
            rows.push(owTotalRow);
        }

        // Create sheet from rows
        const ws = XLSX.utils.aoa_to_sheet(rows);

        // Set column widths
        const colWidths = [{ wch: 30 }]; // First column (vak naam) wider
        for (let i = 1; i < (rows[0]?.length || 10); i++) {
            colWidths.push({ wch: 12 });
        }
        ws['!cols'] = colWidths;

        // Truncate sheet name to 31 chars (Excel limit)
        const sheetName = leerjaar.naam.substring(0, 31);
        XLSX.utils.book_append_sheet(wb, ws, sheetName);
    });

    // Generate filename with date
    const today = new Date().toISOString().slice(0, 10);
    XLSX.writeFile(wb, `Lessen_${today}.xlsx`);
}
window.exportLessenToExcel = exportLessenToExcel;

function deleteVak(vakId) {
    if (!confirm('Weet je zeker dat je dit vak wilt verwijderen?')) return;
    state.vakken = state.vakken.filter(v => v.id !== vakId);
    state.toewijzingen = state.toewijzingen.filter(t => !t.blokjeId.startsWith(vakId));
    saveToLocalStorage();
    renderVakkenLijst();
}

function editVak(vakId) {
    const vak = state.vakken.find(v => v.id === vakId);
    if (!vak) return;

    // Fill form with vak data
    document.getElementById('edit-vak-id').value = vak.id;
    document.getElementById('edit-vak-naam').value = vak.naam;
    document.getElementById('edit-vak-kleur').value = vak.kleur || '#6366f1';
    document.getElementById('edit-vak-opslagfactor').value = (vak.opslagfactor !== undefined) ? vak.opslagfactor : 40;

    // Display klassen in header
    const klassenDisplay = document.getElementById('edit-vak-klassen-display');
    if (klassenDisplay) {
        const klassen = vak.klassen || [];
        klassenDisplay.textContent = klassen.length > 0 ? klassen.join(', ') : 'Geen klassen';
    }

    // Set type toggle
    const type = vak.type || 'basisweken';
    const isOntwikkelweken = type === 'ontwikkelweken';
    document.getElementById('edit-vak-type-toggle').checked = isOntwikkelweken;
    document.getElementById('edit-vak-type-value').value = type;

    // Update type toggle labels
    const typeLabels = document.querySelectorAll('.edit-vak-type-label');
    typeLabels[0].classList.toggle('active', !isOntwikkelweken);
    typeLabels[1].classList.toggle('active', isOntwikkelweken);

    // Update type hint
    const eenhedenLabel = document.getElementById('edit-eenheden-label');
    if (eenhedenLabel) {
        eenhedenLabel.textContent = isOntwikkelweken ? 'Aantal eenheden per ontwikkelweek' : 'Aantal eenheden per basisweek';
    }

    // Set splitsbaar toggle
    const isSplitsbaar = vak.splitsbaar !== false;
    document.getElementById('edit-vak-splitsbaar-toggle').checked = !isSplitsbaar;
    document.getElementById('edit-vak-splitsbaar-value').value = isSplitsbaar ? 'true' : 'false';

    // Update splitsbaar toggle labels
    const splitsbaarLabels = document.querySelectorAll('.edit-splitsbaar-label');
    splitsbaarLabels[0].classList.toggle('active', isSplitsbaar);
    splitsbaarLabels[1].classList.toggle('active', !isSplitsbaar);

    // Update splitsbaar hint
    const splitsbaarHint = document.getElementById('edit-splitsbaar-hint');
    if (splitsbaarHint) {
        splitsbaarHint.textContent = isSplitsbaar ? 'Kan over meerdere teamleden worden verdeeld' : 'Wordt als geheel aan 1 teamlid gekoppeld';
    }

    // Show/hide containers based on type
    const periodesContainer = document.getElementById('edit-periodes-container');
    const owContainer = document.getElementById('edit-ow-container');
    if (isOntwikkelweken) {
        periodesContainer.style.display = 'none';
        owContainer.style.display = 'block';
    } else {
        periodesContainer.style.display = 'block';
        owContainer.style.display = 'none';
    }

    // Fill periode values
    if (vak.periodes) {
        document.getElementById('edit-vak-p1').value = vak.periodes[1] || 0;
        document.getElementById('edit-vak-p2').value = vak.periodes[2] || 0;
        document.getElementById('edit-vak-p3').value = vak.periodes[3] || 0;
        document.getElementById('edit-vak-p4').value = vak.periodes[4] || 0;
    }

    // Fill OW values
    if (vak.ontwikkelweken) {
        for (let i = 1; i <= 8; i++) {
            document.getElementById(`edit-vak-ow${i}`).value = vak.ontwikkelweken[i] || 0;
        }
    }

    // Show modal
    document.getElementById('edit-vak-modal').style.display = 'flex';
}

function closeEditVakModal() {
    document.getElementById('edit-vak-modal').style.display = 'none';
}

function saveEditVak() {
    const vakId = document.getElementById('edit-vak-id').value;
    const vak = state.vakken.find(v => v.id === vakId);
    if (!vak) {
        closeEditVakModal();
        return;
    }

    const type = document.getElementById('edit-vak-type-value').value;

    // Update vak properties
    vak.naam = document.getElementById('edit-vak-naam').value.trim();
    vak.kleur = document.getElementById('edit-vak-kleur').value;
    const opslagfactorVal = parseInt(document.getElementById('edit-vak-opslagfactor').value);
    vak.opslagfactor = !isNaN(opslagfactorVal) ? opslagfactorVal : 40;
    vak.splitsbaar = document.getElementById('edit-vak-splitsbaar-value').value === 'true';
    vak.type = type;

    if (type === 'ontwikkelweken') {
        vak.ontwikkelweken = {
            1: parseInt(document.getElementById('edit-vak-ow1').value) || 0,
            2: parseInt(document.getElementById('edit-vak-ow2').value) || 0,
            3: parseInt(document.getElementById('edit-vak-ow3').value) || 0,
            4: parseInt(document.getElementById('edit-vak-ow4').value) || 0,
            5: parseInt(document.getElementById('edit-vak-ow5').value) || 0,
            6: parseInt(document.getElementById('edit-vak-ow6').value) || 0,
            7: parseInt(document.getElementById('edit-vak-ow7').value) || 0,
            8: parseInt(document.getElementById('edit-vak-ow8').value) || 0
        };
        vak.periodes = null;
    } else {
        vak.periodes = {
            1: parseInt(document.getElementById('edit-vak-p1').value) || 0,
            2: parseInt(document.getElementById('edit-vak-p2').value) || 0,
            3: parseInt(document.getElementById('edit-vak-p3').value) || 0,
            4: parseInt(document.getElementById('edit-vak-p4').value) || 0
        };
        vak.ontwikkelweken = null;
    }

    saveToLocalStorage();
    renderVakkenLijst();
    closeEditVakModal();
}

function initEditVakForm() {
    const form = document.getElementById('form-edit-vak');
    if (!form) return;

    const periodesContainer = document.getElementById('edit-periodes-container');
    const owContainer = document.getElementById('edit-ow-container');

    // Type toggle handling
    const typeToggle = document.getElementById('edit-vak-type-toggle');
    const typeValue = document.getElementById('edit-vak-type-value');
    const typeLabels = document.querySelectorAll('.edit-vak-type-label');
    const eenhedenLabel = document.getElementById('edit-eenheden-label');

    function updateEditTypeState(isOntwikkelweken) {
        if (isOntwikkelweken) {
            typeValue.value = 'ontwikkelweken';
            typeLabels[0].classList.remove('active');
            typeLabels[1].classList.add('active');
            periodesContainer.style.display = 'none';
            owContainer.style.display = 'block';
            if (eenhedenLabel) eenhedenLabel.textContent = 'Aantal eenheden per ontwikkelweek';
        } else {
            typeValue.value = 'basisweken';
            typeLabels[0].classList.add('active');
            typeLabels[1].classList.remove('active');
            periodesContainer.style.display = 'block';
            owContainer.style.display = 'none';
            if (eenhedenLabel) eenhedenLabel.textContent = 'Aantal eenheden per basisweek';
        }
    }

    if (typeToggle) {
        typeToggle.addEventListener('change', () => {
            updateEditTypeState(typeToggle.checked);
        });
    }

    typeLabels.forEach(label => {
        label.addEventListener('click', () => {
            const isOntwikkelweken = label.dataset.value === 'ontwikkelweken';
            typeToggle.checked = isOntwikkelweken;
            updateEditTypeState(isOntwikkelweken);
        });
    });

    // Splitsbaar toggle handling
    const splitsbaarToggle = document.getElementById('edit-vak-splitsbaar-toggle');
    const splitsbaarValue = document.getElementById('edit-vak-splitsbaar-value');
    const splitsbaarLabels = document.querySelectorAll('.edit-splitsbaar-label');
    const splitsbaarHint = document.getElementById('edit-splitsbaar-hint');

    function updateEditSplitsbaarState(isNietSplitsbaar) {
        if (isNietSplitsbaar) {
            splitsbaarValue.value = 'false';
            splitsbaarLabels[0].classList.remove('active');
            splitsbaarLabels[1].classList.add('active');
            if (splitsbaarHint) splitsbaarHint.textContent = 'Wordt als geheel aan 1 teamlid gekoppeld';
        } else {
            splitsbaarValue.value = 'true';
            splitsbaarLabels[0].classList.add('active');
            splitsbaarLabels[1].classList.remove('active');
            if (splitsbaarHint) splitsbaarHint.textContent = 'Kan over meerdere teamleden worden verdeeld';
        }
    }

    if (splitsbaarToggle) {
        splitsbaarToggle.addEventListener('change', () => {
            updateEditSplitsbaarState(splitsbaarToggle.checked);
        });
    }

    splitsbaarLabels.forEach(label => {
        label.addEventListener('click', () => {
            const isNietSplitsbaar = label.dataset.value === 'niet-splitsbaar';
            splitsbaarToggle.checked = isNietSplitsbaar;
            updateEditSplitsbaarState(isNietSplitsbaar);
        });
    });

    // Form submit handler
    form.addEventListener('submit', (e) => {
        e.preventDefault();

        const vakId = document.getElementById('edit-vak-id').value;
        const vak = state.vakken.find(v => v.id === vakId);
        if (!vak) return;

        const type = document.getElementById('edit-vak-type-value').value;

        // Update vak properties
        vak.naam = document.getElementById('edit-vak-naam').value.trim();
        vak.kleur = document.getElementById('edit-vak-kleur').value;
        const opslagfactorVal = parseInt(document.getElementById('edit-vak-opslagfactor').value);
        vak.opslagfactor = !isNaN(opslagfactorVal) ? opslagfactorVal : 40;
        vak.splitsbaar = document.getElementById('edit-vak-splitsbaar-value').value === 'true';
        vak.type = type;

        if (type === 'ontwikkelweken') {
            vak.ontwikkelweken = {
                1: parseInt(document.getElementById('edit-vak-ow1').value) || 0,
                2: parseInt(document.getElementById('edit-vak-ow2').value) || 0,
                3: parseInt(document.getElementById('edit-vak-ow3').value) || 0,
                4: parseInt(document.getElementById('edit-vak-ow4').value) || 0,
                5: parseInt(document.getElementById('edit-vak-ow5').value) || 0,
                6: parseInt(document.getElementById('edit-vak-ow6').value) || 0,
                7: parseInt(document.getElementById('edit-vak-ow7').value) || 0,
                8: parseInt(document.getElementById('edit-vak-ow8').value) || 0
            };
            vak.periodes = null;
        } else {
            vak.periodes = {
                1: parseInt(document.getElementById('edit-vak-p1').value) || 0,
                2: parseInt(document.getElementById('edit-vak-p2').value) || 0,
                3: parseInt(document.getElementById('edit-vak-p3').value) || 0,
                4: parseInt(document.getElementById('edit-vak-p4').value) || 0
            };
            vak.ontwikkelweken = null;
        }

        saveToLocalStorage();
        renderVakkenLijst();
        // Close modal explicitly
        document.getElementById('edit-vak-modal').style.display = 'none';
    });
}


// ============================================
// DOCENTEN (TEAMLEDENBEHEER) + O(1) STATE INDEX
// ============================================

// Fast O(1) parser for blokjeId ("<vakId>-<klas>-<P1|OW1>-<num>")
function parseBlokjeIdFast(blokjeId, vakById) {
    if (!blokjeId) return null;
    const lastDash = blokjeId.lastIndexOf('-');
    if (lastDash <= 0) return null;
    const unitNum = parseInt(blokjeId.slice(lastDash + 1), 10);
    if (isNaN(unitNum)) return null;

    const prevDash = blokjeId.lastIndexOf('-', lastDash - 1);
    if (prevDash <= 0) return null;
    const pToken = blokjeId.slice(prevDash + 1, lastDash);
    const head = blokjeId.slice(0, prevDash); // "<vakId>-<klas>"

    let vak = null;
    let klas = '';
    let pos = head.indexOf('-');
    while (pos > 0) {
        const candidateId = head.slice(0, pos);
        const found = vakById.get(candidateId);
        if (found) {
            vak = found;
            klas = head.slice(pos + 1);
            break;
        }
        pos = head.indexOf('-', pos + 1);
    }

    if (!vak) return null;
    return { vak, klas, pToken, unitNum };
}

// Single-pass cached index for O(1) lookups across Lessons, Dashboard, Popover & Urenbonnetje
function getStateIndex() {
    const bwKey = `${state.basisweken?.[1] || 8}-${state.basisweken?.[2] || 8}-${state.basisweken?.[3] || 8}-${state.basisweken?.[4] || 8}`;
    if (_stateIndex &&
        _stateIndex.toewijzingenRef === state.toewijzingen &&
        _stateIndex.toewijzingenLen === state.toewijzingen.length &&
        _stateIndex.docentenRef === state.docenten &&
        _stateIndex.docentenLen === state.docenten.length &&
        _stateIndex.vakkenRef === state.vakken &&
        _stateIndex.vakkenLen === state.vakken.length &&
        _stateIndex.takenRef === state.taken &&
        _stateIndex.takenLen === state.taken.length &&
        _stateIndex.docentTakenRef === state.docentTaken &&
        _stateIndex.docentTakenLen === state.docentTaken.length &&
        _stateIndex.basiswekenKey === bwKey) {
        return _stateIndex;
    }

    const BESCHIKBAAR_PER_FTE = 1600;
    const vakById = new Map();
    for (let i = 0; i < state.vakken.length; i++) {
        const v = state.vakken[i];
        vakById.set(v.id, v);
    }

    const docentById = new Map();
    const docentStatsById = new Map();
    for (let i = 0; i < state.docenten.length; i++) {
        const d = state.docenten[i];
        docentById.set(d.id, d);
        const brutoFTE = d.aanstellingBruto ?? d.aanstelling ?? 1.0;
        const inhouding = d.inhouding ?? 0;
        const nettoFTE = Math.max(0, brutoFTE - inhouding);
        const beschikbareUren = nettoFTE * BESCHIKBAAR_PER_FTE;
        const onderwijsBeschikbaar = beschikbareUren * 0.75;
        const takenBeschikbaar = beschikbareUren * 0.25;
        docentStatsById.set(d.id, {
            brutoFTE,
            inhouding,
            nettoFTE,
            beschikbareUren,
            onderwijsBeschikbaar,
            takenBeschikbaar,
            onderwijsGeselecteerd: 0,
            takenGeselecteerd: 0,
            onderwijsVerschil: onderwijsBeschikbaar,
            takenVerschil: takenBeschikbaar,
            totaalVerschil: beschikbareUren,
            basisKlokuren: { 1: 0, 2: 0, 3: 0, 4: 0 },
            owKlokuren: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0 },
            perKlas: {}
        });
    }

    // Single pass over toewijzingen: build blokje map AND accumulate all teacher hours + weekly breakdown!
    const toewijzingByBlokjeId = new Map();
    for (let i = 0; i < state.toewijzingen.length; i++) {
        const t = state.toewijzingen[i];
        if (!t || !t.blokjeId) continue;
        toewijzingByBlokjeId.set(t.blokjeId, t);

        const stats = docentStatsById.get(t.docentId);
        if (!stats) continue;

        const parsed = parseBlokjeIdFast(t.blokjeId, vakById);
        if (!parsed) continue;
        const { vak, klas, pToken, unitNum } = parsed;
        if (vak.klassen && klas && !vak.klassen.includes(klas)) continue;

        const factor = (vak.opslagfactor !== undefined) ? vak.opslagfactor : 40;
        const pStr = (t.periode || pToken || '').toString();

        if (pToken.startsWith('OW') || pStr.startsWith('OW')) {
            const owNum = parseInt((pToken.startsWith('OW') ? pToken : pStr).substring(2), 10);
            const maxUnits = vak.ontwikkelweken?.[owNum] || 0;
            if (!isNaN(owNum) && unitNum >= 1 && unitNum <= maxUnits) {
                stats.onderwijsGeselecteerd += 0.5 * (1 + factor / 100);
                stats.owKlokuren[owNum] = (stats.owKlokuren[owNum] || 0) + 0.5;
                if (klas) {
                    if (!stats.perKlas[klas]) {
                        stats.perKlas[klas] = { P1: 0, P2: 0, P3: 0, P4: 0, owTotaal: 0, ow: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0 } };
                    }
                    stats.perKlas[klas].ow[owNum] += 0.5;
                    stats.perKlas[klas].owTotaal += 0.5;
                }
            }
        } else {
            const pNum = parseInt((pToken.startsWith('P') ? pToken : pStr).replace('P', ''), 10);
            const maxUnits = vak.periodes?.[pNum] || 0;
            if (!isNaN(pNum) && pNum >= 1 && pNum <= 4 && unitNum >= 1 && unitNum <= maxUnits) {
                const basiswekenAantal = state.basisweken[pNum] || 8;
                stats.onderwijsGeselecteerd += 0.5 * basiswekenAantal * (1 + factor / 100);
                stats.basisKlokuren[pNum] = (stats.basisKlokuren[pNum] || 0) + 0.5;
                if (klas) {
                    if (!stats.perKlas[klas]) {
                        stats.perKlas[klas] = { P1: 0, P2: 0, P3: 0, P4: 0, owTotaal: 0, ow: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0 } };
                    }
                    stats.perKlas[klas][`P${pNum}`] += 0.5;
                }
            }
        }
    }

    // Build fast docentTaken lookup set & accumulate taken hours
    const docentTakenSet = new Set();
    for (let i = 0; i < state.docentTaken.length; i++) {
        const dt = state.docentTaken[i];
        docentTakenSet.add(`${dt.docentId}|${dt.taakId}`);
    }

    for (let ti = 0; ti < state.taken.length; ti++) {
        const taak = state.taken[ti];
        const baseUren = Object.values(taak.urenPerPeriode || {}).reduce((a, b) => a + b, 0);
        for (let di = 0; di < state.docenten.length; di++) {
            const d = state.docenten[di];
            if (taak.voorIedereen || docentTakenSet.has(`${d.id}|${taak.id}`)) {
                const stats = docentStatsById.get(d.id);
                if (stats) {
                    stats.takenGeselecteerd += taak.naarRato ? (baseUren * stats.nettoFTE) : baseUren;
                }
            }
        }
    }

    // Finalize balances
    docentStatsById.forEach(stats => {
        stats.onderwijsVerschil = stats.onderwijsBeschikbaar - stats.onderwijsGeselecteerd;
        stats.takenVerschil = stats.takenBeschikbaar - stats.takenGeselecteerd;
        stats.totaalVerschil = stats.onderwijsVerschil + stats.takenVerschil;
    });

    _stateIndex = {
        toewijzingenRef: state.toewijzingen,
        toewijzingenLen: state.toewijzingen.length,
        docentenRef: state.docenten,
        docentenLen: state.docenten.length,
        vakkenRef: state.vakken,
        vakkenLen: state.vakken.length,
        takenRef: state.taken,
        takenLen: state.taken.length,
        docentTakenRef: state.docentTaken,
        docentTakenLen: state.docentTaken.length,
        basiswekenKey: bwKey,
        vakById,
        docentById,
        toewijzingByBlokjeId,
        docentTakenSet,
        docentStatsById
    };
    return _stateIndex;
}

// Shared helper: calculate available, assigned, and remaining hours for a docent (O(1) via state index)
function calculateDocentHours(docent) {
    if (!docent) {
        return {
            brutoFTE: 0, inhouding: 0, nettoFTE: 0, beschikbareUren: 0,
            onderwijsBeschikbaar: 0, takenBeschikbaar: 0,
            onderwijsGeselecteerd: 0, takenGeselecteerd: 0,
            onderwijsVerschil: 0, takenVerschil: 0, totaalVerschil: 0,
            basisKlokuren: { 1: 0, 2: 0, 3: 0, 4: 0 },
            owKlokuren: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0 },
            perKlas: {}
        };
    }
    const idx = getStateIndex();
    const cached = idx.docentStatsById.get(docent.id);
    if (cached) return cached;

    // Fallback if docent is not in state.docenten
    const BESCHIKBAAR_PER_FTE = 1600;
    const brutoFTE = docent.aanstellingBruto ?? docent.aanstelling ?? 1.0;
    const inhouding = docent.inhouding ?? 0;
    const nettoFTE = Math.max(0, brutoFTE - inhouding);
    const beschikbareUren = nettoFTE * BESCHIKBAAR_PER_FTE;
    return {
        brutoFTE, inhouding, nettoFTE, beschikbareUren,
        onderwijsBeschikbaar: beschikbareUren * 0.75,
        takenBeschikbaar: beschikbareUren * 0.25,
        onderwijsGeselecteerd: 0, takenGeselecteerd: 0,
        onderwijsVerschil: beschikbareUren * 0.75,
        takenVerschil: beschikbareUren * 0.25,
        totaalVerschil: beschikbareUren,
        basisKlokuren: { 1: 0, 2: 0, 3: 0, 4: 0 },
        owKlokuren: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0 },
        perKlas: {}
    };
}

function initDocentenForm() {
    const form = document.getElementById('form-docent');
    if (!form) return;

    form.addEventListener('submit', (e) => {
        e.preventDefault();

        const naamInput = document.getElementById('docent-naam');
        const typeInput = document.getElementById('docent-type');
        const aanstellingInput = document.getElementById('docent-aanstelling');
        const inhoudingInput = document.getElementById('docent-inhouding');

        const naam = naamInput.value.trim();
        const docenttype = typeInput ? typeInput.value.trim() : '';
        const aanstellingBruto = parseFloat(aanstellingInput.value);
        const inhouding = parseFloat(inhoudingInput.value) || 0;

        if (!naam) {
            alert('Vul een naam (afkorting) in.');
            return;
        }

        const duplicate = state.docenten.some(d => (d.naam || '').toLowerCase() === naam.toLowerCase());
        if (duplicate) {
            alert(`Teamlid "${naam}" bestaat al in dit team.`);
            return;
        }

        const bruto = isNaN(aanstellingBruto) ? 1.0 : aanstellingBruto;
        addDocent(naam, bruto, inhouding, docenttype);

        form.reset();
        aanstellingInput.value = '1.0';
        inhoudingInput.value = '0';
        naamInput.focus();
    });
}

function addDocent(naam, aanstellingBruto = 1.0, inhouding = 0, docenttype = '') {
    const docent = normalizeDocent({
        id: generateId(),
        naam: naam,
        afkorting: naam,
        aanstellingBruto: aanstellingBruto,
        inhouding: inhouding,
        docenttype: docenttype,
        kleur: getRandomColor()
    });

    state.docenten.push(docent);

    // Automatically link any "voor iedereen" tasks to the new teamlid
    state.taken.forEach(taak => {
        if (taak.voorIedereen) {
            state.docentTaken.push({
                docentId: docent.id,
                taakId: taak.id,
                periodes: { ...(taak.urenPerPeriode || { 1: 0, 2: 0, 3: 0, 4: 0 }) }
            });
        }
    });

    saveToLocalStorage();
    renderAll();
}

function renderDocentenLijst() {
    const container = document.getElementById('docenten-lijst');
    if (!container) return;

    const countBadge = document.getElementById('docenten-count-badge');
    if (countBadge) {
        const n = state.docenten.length;
        const totaalNettoFTE = state.docenten.reduce((sum, d) => {
            const bruto = d.aanstellingBruto ?? d.aanstelling ?? 1.0;
            const inh = d.inhouding ?? 0;
            return sum + Math.max(0, bruto - inh);
        }, 0);
        countBadge.textContent = n > 0 ? `${n} teamleden • ${totaalNettoFTE.toFixed(2)} netto FTE` : '';
    }

    if (!state.docenten || state.docenten.length === 0) {
        container.innerHTML = '<p class="empty-state">Nog geen teamleden toegevoegd. Voeg links je eerste teamlid toe.</p>';
        return;
    }

    const sortedDocenten = sortDocenten(state.docenten);

    container.innerHTML = sortedDocenten.map(docent => {
        const hrs = calculateDocentHours(docent);
        const displayName = escapeHtml(docent.naam || docent.afkorting || 'Onbekend');
        const afkorting = (docent.naam || docent.afkorting || '').substring(0, 3).toLowerCase();
        const typeHtml = docent.docenttype
            ? `<span class="docent-type-pill">${escapeHtml(docent.docenttype)}</span>`
            : '';

        const ondCls = hrs.onderwijsVerschil >= 0 ? 'saldo-pos' : 'saldo-neg';
        const ondSign = hrs.onderwijsVerschil >= 0 ? '+' : '';
        const taakCls = hrs.takenVerschil >= 0 ? 'saldo-pos' : 'saldo-neg';
        const taakSign = hrs.takenVerschil >= 0 ? '+' : '';

        return `
            <div class="docent-card">
                <div class="docent-header">
                    <div class="docent-naam-container">
                        <span class="docent-afkorting-label">${escapeHtml(afkorting)}</span>
                        <div class="docent-naam-groot">${displayName}</div>
                        ${typeHtml}
                    </div>
                    <div class="docent-actions">
                        <button class="docent-edit" onclick="editDocent('${docent.id}')" title="Bewerken">✏️</button>
                        <button class="docent-delete" onclick="deleteDocent('${docent.id}')" title="Verwijderen">🗑️</button>
                    </div>
                </div>
                <div class="docent-fte-grid">
                    <div class="fte-item">
                        <span class="fte-label">Bruto FTE</span>
                        <span class="fte-value">${hrs.brutoFTE.toFixed(2)}</span>
                    </div>
                    <div class="fte-item">
                        <span class="fte-label">Inhouding</span>
                        <span class="fte-value">${hrs.inhouding.toFixed(2)}</span>
                    </div>
                    <div class="fte-item highlight">
                        <span class="fte-label">Netto FTE</span>
                        <span class="fte-value">${hrs.nettoFTE.toFixed(2)}</span>
                    </div>
                    <div class="fte-item highlight">
                        <span class="fte-label">Beschikbaar</span>
                        <span class="fte-value">${hrs.beschikbareUren.toFixed(0)}u</span>
                    </div>
                </div>
                <div class="docent-verdeling">
                    <div class="verdeling-item onderwijs" title="Toegewezen: ${hrs.onderwijsGeselecteerd.toFixed(1)}u van ${hrs.onderwijsBeschikbaar.toFixed(0)}u">
                        <span class="verdeling-label">75% 🎓 (${hrs.onderwijsBeschikbaar.toFixed(0)}u)</span>
                        <span class="verdeling-value ${ondCls}">${ondSign}${hrs.onderwijsVerschil.toFixed(0)}u</span>
                    </div>
                    <div class="verdeling-item taken" title="Toegewezen: ${hrs.takenGeselecteerd.toFixed(1)}u van ${hrs.takenBeschikbaar.toFixed(0)}u">
                        <span class="verdeling-label">25% ✅ (${hrs.takenBeschikbaar.toFixed(0)}u)</span>
                        <span class="verdeling-value ${taakCls}">${taakSign}${hrs.takenVerschil.toFixed(0)}u</span>
                    </div>
                </div>
            </div>
        `;
    }).join('');
}

function deleteDocent(docentId) {
    const docent = state.docenten.find(d => d.id === docentId);
    if (!docent) return;

    const lessonCount = state.toewijzingen.filter(t => t.docentId === docentId).length;
    const taskCount = state.docentTaken.filter(dt => dt.docentId === docentId).length;
    const extraMsg = (lessonCount > 0 || taskCount > 0)
        ? `\n\nLet op: ${lessonCount} leseenheden en ${taskCount} taak-koppelingen van "${docent.naam}" worden ook vrijgegeven.`
        : '';

    if (!confirm(`Weet je zeker dat je teamlid "${docent.naam}" wilt verwijderen?${extraMsg}`)) {
        return;
    }

    state.docenten = state.docenten.filter(d => d.id !== docentId);
    state.toewijzingen = state.toewijzingen.filter(t => t.docentId !== docentId);
    state.docentTaken = state.docentTaken.filter(dt => dt.docentId !== docentId);
    if (state.geselecteerdeDocent === docentId) state.geselecteerdeDocent = null;

    saveToLocalStorage();
    renderAll();
}

function updateDocentSelector() {
    const selector = document.getElementById('select-docent');
    if (!selector) return;

    const sortedDocenten = sortDocenten(state.docenten);

    if (sortedDocenten.length === 0) {
        selector.innerHTML = '<option value="">-- Geen teamleden --</option>';
        state.geselecteerdeDocent = null;
        return;
    }

    selector.innerHTML = sortedDocenten.map(d =>
        `<option value="${d.id}">${escapeHtml(d.naam)}</option>`
    ).join('');

    let selectedId = null;
    if (state.geselecteerdeDocent && sortedDocenten.some(d => d.id === state.geselecteerdeDocent)) {
        selectedId = state.geselecteerdeDocent;
    } else {
        selectedId = sortedDocenten[0].id;
    }

    selector.value = selectedId;
    state.geselecteerdeDocent = selectedId;
}

// Edit Docent Functions
function editDocent(docentId) {
    const docent = state.docenten.find(d => d.id === docentId);
    if (!docent) return;

    document.getElementById('edit-docent-id').value = docent.id;
    document.getElementById('edit-docent-naam').value = docent.naam || '';
    const typeEl = document.getElementById('edit-docent-type');
    if (typeEl) typeEl.value = docent.docenttype || '';
    document.getElementById('edit-docent-aanstelling').value = docent.aanstellingBruto ?? 1.0;
    document.getElementById('edit-docent-inhouding').value = docent.inhouding ?? 0;

    document.getElementById('edit-docent-modal').style.display = 'flex';
}

function closeEditDocentModal() {
    document.getElementById('edit-docent-modal').style.display = 'none';
}

function saveEditDocent() {
    const docentId = document.getElementById('edit-docent-id').value;
    const docent = state.docenten.find(d => d.id === docentId);
    if (!docent) return;

    const nieuweNaam = document.getElementById('edit-docent-naam').value.trim();
    if (!nieuweNaam) {
        alert('Naam (afkorting) mag niet leeg zijn.');
        return;
    }

    const duplicate = state.docenten.some(d => d.id !== docentId && (d.naam || '').toLowerCase() === nieuweNaam.toLowerCase());
    if (duplicate) {
        alert(`Teamlid "${nieuweNaam}" bestaat al.`);
        return;
    }

    const brutoVal = parseFloat(document.getElementById('edit-docent-aanstelling').value);
    const inhVal = parseFloat(document.getElementById('edit-docent-inhouding').value) || 0;
    const typeEl = document.getElementById('edit-docent-type');

    docent.naam = nieuweNaam;
    docent.afkorting = nieuweNaam;
    docent.docenttype = typeEl ? typeEl.value.trim() : (docent.docenttype || '');
    docent.aanstellingBruto = isNaN(brutoVal) ? 1.0 : brutoVal;
    docent.inhouding = inhVal;
    docent.aanstelling = Math.max(0, docent.aanstellingBruto - docent.inhouding);

    saveToLocalStorage();
    renderAll();
}

// ============================================
// BLOKJES GENERATION
// ============================================

function generateAllBlokjes() {
    const blokjes = [];

    state.vakken.forEach(vak => {
        const totalClasses = vak.klassen ? vak.klassen.length : 0;
        const klassen = vak.klassen || [];

        klassen.forEach((klas, klasIndex) => {
            const tintedColor = getClassTintedColor(vak.kleur, klasIndex, totalClasses);

            if (vak.type === 'ontwikkelweken' && vak.ontwikkelweken) {
                // Generate blokjes for ontwikkelweken (OW1-OW8)
                [1, 2, 3, 4, 5, 6, 7, 8].forEach(ow => {
                    const count = vak.ontwikkelweken[ow] || 0;
                    // Map OW to parent period: OW1-2 = P1, OW3-4 = P2, etc.
                    const parentPeriode = Math.ceil(ow / 2);
                    for (let i = 1; i <= count; i++) {
                        blokjes.push({
                            id: `${vak.id}-${klas}-OW${ow}-${i}`,
                            vakId: vak.id,
                            vakNaam: vak.naam,
                            kleur: tintedColor,
                            baseKleur: vak.kleur,
                            klas: klas,
                            ontwikkelweek: ow,
                            parentPeriode: parentPeriode,
                            periode: `OW${ow}`,
                            nummer: i,
                            isOntwikkelweek: true
                        });
                    }
                });
            } else if (vak.periodes) {
                // Generate blokjes for basisweken (P1-P4)
                [1, 2, 3, 4].forEach(periode => {
                    const count = vak.periodes[periode] || 0;
                    for (let i = 1; i <= count; i++) {
                        blokjes.push({
                            id: `${vak.id}-${klas}-P${periode}-${i}`,
                            vakId: vak.id,
                            vakNaam: vak.naam,
                            kleur: tintedColor,
                            baseKleur: vak.kleur,
                            klas: klas,
                            periode: periode,
                            nummer: i,
                            isOntwikkelweek: false
                        });
                    }
                });
            }
        });
    });

    return blokjes;
}

function getAvailableBlokjes() {
    const allBlokjes = generateAllBlokjes();
    const toegewezenIds = new Set(state.toewijzingen.map(t => t.blokjeId));
    return allBlokjes.filter(b => !toegewezenIds.has(b.id));
}

function getBlokjesForDocent(docentId) {
    return state.toewijzingen
        .filter(t => t.docentId === docentId)
        .map(t => {
            const allBlokjes = generateAllBlokjes();
            const blokje = allBlokjes.find(b => b.id === t.blokjeId);
            return blokje ? { ...blokje, toewijzingPeriode: t.periode } : null;
        })
        .filter(b => b !== null);
}

// ============================================
// QUICK-ASSIGN ENGINE (POPOVER + BRUSH MODE)
// ============================================

const quickAssignState = {
    isOpen: false,
    type: null, // 'lesson' | 'task'
    // Lesson context
    vakId: null,
    klas: null,
    periodeKey: null,
    mode: 'single', // 'single' | 'split'
    slots: [], // [{ docentId: string|null, count: number }]
    activeSlotIndex: 0,
    applyToEmptyPeriods: false,
    // Task context
    taakId: null,
    // Shared popover UI state
    searchQuery: '',
    highlightedIndex: 0,
    anchorEl: null,
    // Brush mode state (shared between Lessen & Dashboard)
    brushDocentId: null,
    recentDocentIds: []
};

let toastTimeout = null;
function showToast(message, options = {}) {
    const el = document.getElementById('app-toast');
    if (!el) return;
    const undoable = !!options.undoable && assignmentUndoStack.length > 0;
    if (undoable) {
        el.innerHTML = `
            <span class="toast-msg">${escapeHtml(message)}</span>
            <button type="button" class="toast-undo-btn" onclick="undoLastAssignment()" title="Ongedaan maken (Ctrl+Z)">↩️ Ongedaan maken</button>
        `;
        el.classList.add('has-action');
    } else {
        el.textContent = message;
        el.classList.remove('has-action');
    }
    el.classList.add('visible');
    if (toastTimeout) clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => {
        el.classList.remove('visible');
    }, undoable ? 4600 : 2400);
}

// ---- UNDO STACK (Ctrl+Z & toast button) ----
const MAX_UNDO_STACK = 25;
let assignmentUndoStack = [];

function captureUndoSnapshot() {
    return {
        toewijzingen: state.toewijzingen.map(t => ({ ...t })),
        docentTaken: state.docentTaken.map(dt => ({ ...dt }))
    };
}

function pushUndoSnapshot(label, preCaptured = null) {
    const snap = preCaptured || captureUndoSnapshot();
    assignmentUndoStack.push({
        label: label || 'Wijziging',
        toewijzingen: snap.toewijzingen,
        docentTaken: snap.docentTaken
    });
    if (assignmentUndoStack.length > MAX_UNDO_STACK) {
        assignmentUndoStack.shift();
    }
}

function undoLastAssignment() {
    if (assignmentUndoStack.length === 0) return false;
    const entry = assignmentUndoStack.pop();
    state.toewijzingen = entry.toewijzingen.map(t => ({ ...t }));
    state.docentTaken = entry.docentTaken.map(dt => ({ ...dt }));
    invalidateStateIndex();
    closeQuickAssignPopover();
    refreshAfterQuickAssign();
    showToast(`↩️ Ongedaan gemaakt: ${entry.label}`);
    return true;
}
window.undoLastAssignment = undoLastAssignment;

function recordRecentDocent(docentId) {
    if (!docentId) return;
    quickAssignState.recentDocentIds = [
        docentId,
        ...quickAssignState.recentDocentIds.filter(id => id !== docentId)
    ].slice(0, 5);
}

function getVakUnitCount(vak, periodeKey) {
    if (!vak || !periodeKey) return 0;
    if (periodeKey.startsWith('OW')) {
        const owNum = parseInt(periodeKey.substring(2), 10);
        return vak.ontwikkelweken ? (vak.ontwikkelweken[owNum] || 0) : 0;
    }
    const pNum = parseInt(periodeKey.replace('P', ''), 10);
    return vak.periodes ? (vak.periodes[pNum] || 0) : 0;
}

function getLessonAssignments(vakId, klas, periodeKey) {
    const idx = getStateIndex();
    const vak = idx.vakById.get(vakId);
    const total = getVakUnitCount(vak, periodeKey);
    const units = [];
    const byDocentMap = new Map();
    let assignedCount = 0;

    for (let num = 1; num <= total; num++) {
        const blokjeId = `${vakId}-${klas}-${periodeKey}-${num}`;
        const toewijzing = idx.toewijzingByBlokjeId.get(blokjeId);
        const docentId = toewijzing ? toewijzing.docentId : null;
        units.push({ num, blokjeId, docentId });
        if (docentId) {
            assignedCount++;
            if (!byDocentMap.has(docentId)) {
                byDocentMap.set(docentId, {
                    docentId,
                    count: 0,
                    docent: idx.docentById.get(docentId) || null
                });
            }
            byDocentMap.get(docentId).count++;
        }
    }

    const byDocent = Array.from(byDocentMap.values());
    const openCount = Math.max(0, total - assignedCount);
    const status = assignedCount === 0 ? 'empty' : (openCount === 0 ? 'complete' : 'partial');

    return { total, assignedCount, openCount, units, byDocent, status };
}

function applyLessonDistribution(vakId, klas, periodeKey, distribution) {
    const vak = getStateIndex().vakById.get(vakId) || state.vakken.find(v => v.id === vakId);
    const total = getVakUnitCount(vak, periodeKey);
    if (!vak || total <= 0) return;

    const prefix = `${vakId}-${klas}-${periodeKey}-`;
    // Remove all existing assignments for this exact lesson slot
    state.toewijzingen = state.toewijzingen.filter(t => !t.blokjeId.startsWith(prefix));

    // Re-assign sequentially from unit 1..total
    let unitNum = 1;
    let lastDocentId = null;
    (distribution || []).forEach(slot => {
        if (!slot.docentId || !slot.count || slot.count <= 0) return;
        const n = Math.min(slot.count, total - unitNum + 1);
        for (let i = 0; i < n; i++) {
            state.toewijzingen.push({
                blokjeId: `${prefix}${unitNum}`,
                docentId: slot.docentId,
                periode: periodeKey
            });
            unitNum++;
        }
        recordRecentDocent(slot.docentId);
        lastDocentId = slot.docentId;
    });
    invalidateStateIndex();
    if (lastDocentId && typeof autoFocusUrenbonnetje === 'function') {
        autoFocusUrenbonnetje(lastDocentId, periodeKey);
    }
}

function copyLessonDistributionAcrossPeriods(vakId, klas, sourcePeriodeKey, overwrite = false) {
    if (!sourcePeriodeKey.startsWith('P')) return 0;
    const vak = state.vakken.find(v => v.id === vakId);
    if (!vak || !vak.periodes) return 0;

    const source = getLessonAssignments(vakId, klas, sourcePeriodeKey);
    if (source.assignedCount === 0) return 0;

    const sourceDist = source.byDocent.map(d => ({ docentId: d.docentId, count: d.count }));
    const isSingleFullDocent = source.byDocent.length === 1 && source.openCount === 0;
    const copiedPeriods = [];

    [1, 2, 3, 4].forEach(p => {
        const targetKey = `P${p}`;
        if (targetKey === sourcePeriodeKey) return;
        const targetTotal = vak.periodes[p] || 0;
        if (targetTotal <= 0) return;

        const targetInfo = getLessonAssignments(vakId, klas, targetKey);
        if (!overwrite && targetInfo.assignedCount > 0) return;

        if (targetTotal === source.total) {
            applyLessonDistribution(vakId, klas, targetKey, sourceDist);
            copiedPeriods.push(targetKey);
        } else if (isSingleFullDocent) {
            applyLessonDistribution(vakId, klas, targetKey, [{ docentId: sourceDist[0].docentId, count: targetTotal }]);
            copiedPeriods.push(targetKey);
        } else {
            // Proportional clamp when unit count differs in another period
            let remaining = targetTotal;
            const scaled = [];
            sourceDist.forEach((s, idx) => {
                if (remaining <= 0) return;
                const c = idx === sourceDist.length - 1 ? Math.min(s.count, remaining) : Math.min(s.count, remaining);
                if (c > 0) {
                    scaled.push({ docentId: s.docentId, count: c });
                    remaining -= c;
                }
            });
            if (scaled.length > 0) {
                applyLessonDistribution(vakId, klas, targetKey, scaled);
                copiedPeriods.push(targetKey);
            }
        }
    });

    return copiedPeriods;
}

function getDocentHoursMap() {
    const idx = getStateIndex();
    const map = {};
    idx.docentStatsById.forEach((stats, id) => {
        map[id] = stats;
    });
    return map;
}

function generateSplitPresets(total) {
    if (total <= 1) return [];
    const presets = [];
    if (total === 2) {
        presets.push([1, 1]);
    } else if (total === 3) {
        presets.push([2, 1], [1, 1, 1]);
    } else if (total === 4) {
        presets.push([2, 2], [3, 1]);
    } else if (total === 5) {
        presets.push([3, 2], [4, 1]);
    } else if (total === 6) {
        presets.push([3, 3], [4, 2], [2, 2, 2]);
    } else if (total === 7) {
        presets.push([4, 3], [5, 2]);
    } else if (total === 8) {
        presets.push([4, 4], [6, 2], [4, 2, 2]);
    } else {
        const half1 = Math.ceil(total / 2);
        const half2 = total - half1;
        presets.push([half1, half2]);
        const t1 = Math.ceil(total / 3);
        const t2 = Math.floor((total - t1) / 2);
        const t3 = total - t1 - t2;
        if (t3 > 0) presets.push([t1, t2, t3]);
    }
    return presets;
}

function calcLessonImpactHours(vak, periodeKey, unitCount) {
    if (!vak || unitCount <= 0) return 0;
    const factor = (vak.opslagfactor !== undefined) ? vak.opslagfactor : 40;
    if (periodeKey.startsWith('OW')) {
        return unitCount * 0.5 * (1 + factor / 100);
    }
    const pNum = parseInt(periodeKey.replace('P', ''), 10);
    const weken = state.basisweken[pNum] || 8;
    return unitCount * 0.5 * weken * (1 + factor / 100);
}

// Fast surgical DOM patcher for Lessen tab (avoids full grid teardown on single clicks)
function patchKlassenViewLessons(changedLessons, forceInPlace = false) {
    if (!changedLessons || changedLessons.length === 0 || (klassenState.onlyOpen && !forceInPlace)) return false;
    const container = document.getElementById('klassen-curriculum-grid');
    if (!container) return false;

    const idx = getStateIndex();
    let patchedAny = false;
    const touchedKlassen = new Set();

    changedLessons.forEach(({ vakId, klas, periodeKey }) => {
        const vak = idx.vakById.get(vakId);
        if (!vak) return;
        const escKlas = klas.replace(/"/g, '\\"');
        const card = container.querySelector(`.klas-les-card[data-vak-id="${vakId}"][data-klas="${escKlas}"][data-periode="${periodeKey}"]`);
        if (card) {
            const temp = document.createElement('div');
            temp.innerHTML = renderKlasLesCard(vak, periodeKey, klas).trim();
            if (temp.firstElementChild) {
                card.replaceWith(temp.firstElementChild);
                patchedAny = true;
                touchedKlassen.add(klas);
            }
        }
    });

    if (!patchedAny) return false;

    // Update header & touched class progress badges in-place (O(1) via index)
    const leerjaar = state.leerjaren.find(l => l.naam === klassenState.geselecteerdLeerjaar);
    if (leerjaar) {
        let alleVakken = state.vakken.filter(v => v.leerjaar === leerjaar.naam);
        if (klassenState.geselecteerdVak && klassenState.geselecteerdVak !== 'alle') {
            alleVakken = alleVakken.filter(v => v.naam === klassenState.geselecteerdVak);
        }
        const klassenToShow = (!klassenState.geselecteerdeKlas || klassenState.geselecteerdeKlas === 'alle')
            ? (leerjaar.klassen || [])
            : [klassenState.geselecteerdeKlas];

        const yearStats = calculateUnfilteredLeerjaarProgress(leerjaar.naam, leerjaar.klassen || [], alleVakken);
        const yearPct = yearStats.total > 0 ? Math.round((yearStats.selected / yearStats.total) * 100) : 0;
        let classTotal = 0, classSelected = 0;
        klassenToShow.forEach(k => {
            const s = calculateKlasProgressUnfiltered(k, alleVakken);
            classTotal += s.total;
            classSelected += s.selected;
        });
        const classPct = classTotal > 0 ? Math.round((classSelected / classTotal) * 100) : 0;
        const classOpen = Math.max(0, classTotal - classSelected);

        const leerjaarTitel = document.getElementById('klassen-leerjaar-titel');
        if (leerjaarTitel) {
            leerjaarTitel.innerHTML = `<span style="color:var(--accent-primary)">${escapeHtml(leerjaar.naam)}</span> <span class="klas-pct-badge">${yearPct}% verdeeld</span>`;
        }
        const titel = document.getElementById('klassen-klas-titel');
        if (titel) {
            const klasLabel = (!klassenState.geselecteerdeKlas || klassenState.geselecteerdeKlas === 'alle')
                ? 'Alle klassen'
                : escapeHtml(klassenState.geselecteerdeKlas);
            const openBadge = classOpen > 0
                ? ` <span class="klas-open-summary">${classOpen} eenh. open</span>`
                : ` <span class="klas-done-summary">✓ 100% verdeeld</span>`;
            titel.innerHTML = `<span style="color:var(--text-primary)">• ${klasLabel}</span>${klassenState.geselecteerdeKlas && klassenState.geselecteerdeKlas !== 'alle' ? ` <span class="klas-pct-badge">${classPct}%</span>` : ''}${openBadge}`;
        }

        touchedKlassen.forEach(k => {
            const escK = k.replace(/"/g, '\\"');
            const hdr = container.querySelector(`.klas-section-header[data-klas="${escK}"]`);
            if (hdr) {
                const ks = calculateKlasProgressUnfiltered(k, alleVakken);
                const kPct = ks.total > 0 ? Math.round((ks.selected / ks.total) * 100) : 0;
                const kOpen = Math.max(0, ks.total - ks.selected);
                hdr.innerHTML = `
                    <h3>🏫 ${escapeHtml(k)}</h3>
                    <span class="klas-pct-badge">${kPct}%</span>
                    ${kOpen > 0 ? `<span class="klas-open-summary">${kOpen} eenh. open</span>` : '<span class="klas-done-summary">✓ compleet</span>'}
                `;
            }
        });

        updateKlassenKlasSelector();
    }

    if (typeof applyDocentHighlightToDOM === 'function') applyDocentHighlightToDOM();
    return true;
}

// Fast surgical DOM patcher for Dashboard -> Lessen (avoids rebuilding full 20-class DOM on clicks)
function patchDashboardLessenLessons(changedLessons, forceInPlace = false) {
    if (!changedLessons || changedLessons.length === 0 || (dashboardState.onlyOpen && !forceInPlace)) return false;
    const container = document.getElementById('dashboard-lessen-grid');
    if (!container) return false;

    const idx = getStateIndex();
    let patchedAny = false;
    const touchedLeerjaren = new Set();
    const touchedKlassen = new Set(); // "leerjaar||klas"

    changedLessons.forEach(({ vakId, klas, periodeKey }) => {
        const vak = idx.vakById.get(vakId);
        if (!vak) return;
        const escKlas = klas.replace(/"/g, '\\"');
        const row = container.querySelector(`.lessen-vak-row[data-vak-id="${vakId}"][data-klas="${escKlas}"][data-periode="${periodeKey}"]`);
        if (row) {
            const temp = document.createElement('div');
            temp.innerHTML = renderDashboardVakRowHtml(vak, klas, periodeKey).trim();
            if (temp.firstElementChild) {
                row.replaceWith(temp.firstElementChild);
                patchedAny = true;
                touchedLeerjaren.add(vak.leerjaar);
                touchedKlassen.add(`${vak.leerjaar}||${klas}`);
            }
        }
    });

    if (!patchedAny) return false;

    // Update affected leerjaar, periode, summary-pill, and class row percentages in-place
    const selectedKlas = dashboardState.selectedKlas || 'alle';
    const selectedVak = dashboardState.selectedVak || 'alle';

    touchedLeerjaren.forEach(ljNaam => {
        const leerjaar = state.leerjaren.find(l => l.naam === ljNaam);
        if (!leerjaar) return;
        const escLj = ljNaam.replace(/"/g, '\\"');
        const section = container.querySelector(`.lessen-leerjaar-section[data-leerjaar="${escLj}"]`);
        if (!section) return;

        const allVakken = state.vakken.filter(v => v.leerjaar === ljNaam);
        const filteredVakken = selectedVak !== 'alle' ? allVakken.filter(v => v.naam === selectedVak) : allVakken;
        const allKlassen = leerjaar.klassen || [];
        const visibleKlassen = selectedKlas !== 'alle' ? allKlassen.filter(k => k === selectedKlas) : allKlassen;

        // Leerjaar badge
        const ljStats = calculateUnfilteredLeerjaarProgress(ljNaam, allKlassen, allVakken);
        const ljPct = ljStats.total > 0 ? Math.round((ljStats.selected / ljStats.total) * 100) : 0;
        const ljBadge = section.querySelector('.lessen-progress-badge');
        if (ljBadge) ljBadge.textContent = `${ljPct}%`;

        // Periode column badges (P1..P4)
        [1, 2, 3, 4].forEach(p => {
            const pStats = calculatePeriodeProgress(ljNaam, visibleKlassen, allVakken, p);
            const pPct = pStats.total > 0 ? Math.round((pStats.selected / pStats.total) * 100) : 0;
            const pBadge = section.querySelector(`.lessen-header-periode[data-periode-col="${p}"] .lessen-progress-small`);
            if (pBadge) pBadge.textContent = `${pPct}%`;
        });

        // Summary pills & row progress for touched klassen in this leerjaar
        touchedKlassen.forEach(key => {
            const [kLj, klas] = key.split('||');
            if (kLj !== ljNaam) return;
            const escK = klas.replace(/"/g, '\\"');
            const kStats = calculateKlasProgress(ljNaam, klas, allVakken);
            const kPct = kStats.total > 0 ? Math.round((kStats.selected / kStats.total) * 100) : 0;
            const pill = section.querySelector(`.lessen-klas-summary-item[data-klas="${escK}"]`);
            if (pill) {
                pill.classList.toggle('has-open', kStats.total > kStats.selected);
                pill.classList.toggle('all-done', kStats.total <= kStats.selected);
                const pctSpan = pill.querySelector('.lessen-klas-summary-pct');
                if (pctSpan) pctSpan.textContent = `${kPct}%`;
            }

            // Update BASIS / OW1 / OW2 row percentages
            const klasGroup = section.querySelector(`.lessen-klas-group[data-klas="${escK}"]`);
            if (klasGroup) {
                const basisEl = klasGroup.querySelector('.lessen-klas-row[data-row-type="basis"] .lessen-klas-progress');
                if (basisEl) basisEl.textContent = `${calcKlasRowTypePct(klas, filteredVakken, 'basis')}%`;
                const ow1El = klasGroup.querySelector('.lessen-klas-row[data-row-type="ow1"] .lessen-klas-progress');
                if (ow1El) ow1El.textContent = `${calcKlasRowTypePct(klas, filteredVakken, 'ow1')}%`;
                const ow2El = klasGroup.querySelector('.lessen-klas-row[data-row-type="ow2"] .lessen-klas-progress');
                if (ow2El) ow2El.textContent = `${calcKlasRowTypePct(klas, filteredVakken, 'ow2')}%`;
            }
        });
    });

    updateOverallProgressBar();
    if (typeof applyDocentHighlightToDOM === 'function') applyDocentHighlightToDOM();
    return true;
}

// Refresh currently active views + brush bar + urenbonnetje after any quick-assign edit
function refreshAfterQuickAssign(changedLessons = null) {
    saveToLocalStorage();
    updateAllBrushBars();

    const activeView = document.querySelector('.view.active')?.id;
    if (activeView === 'view-klassen') {
        if (!patchKlassenViewLessons(changedLessons)) {
            renderKlassenCurriculum();
        }
    } else if (activeView === 'view-dashboard') {
        if (dashboardState.currentNiveau === 1) {
            if (!patchDashboardLessenLessons(changedLessons)) {
                renderDashboardLessen();
            }
        } else if (dashboardState.currentNiveau === 2) {
            renderDashboardTaken();
        } else if (dashboardState.currentNiveau === 3) {
            renderDashboardPvi();
        }
    } else if (activeView === 'view-taken') {
        renderTakenSelectie();
    } else if (activeView === 'view-verdeling') {
        renderVerdelingView();
    } else if (activeView === 'view-docenten') {
        renderDocentenLijst();
    }

    if (typeof renderUrenbonnetje === 'function') {
        renderUrenbonnetje();
    }
}

// ---- BRUSH MODE ----

function setBrushDocent(docentId) {
    const newId = docentId || null;
    quickAssignState.brushDocentId = (quickAssignState.brushDocentId === newId) ? null : newId;
    if (quickAssignState.brushDocentId) {
        recordRecentDocent(quickAssignState.brushDocentId);
        autoFocusUrenbonnetje(quickAssignState.brushDocentId);
        const docent = getStateIndex().docentById.get(quickAssignState.brushDocentId);
        showToast(`🖌️ Kwast-modus aan: ${docent?.naam || ''} (klik lessen om toe te wijzen, Esc = uit)`);
    }
    closeQuickAssignPopover();
    updateAllBrushBars();
    renderUrenbonnetje();
    document.body.classList.toggle('brush-mode-active', !!quickAssignState.brushDocentId);
}
window.setBrushDocent = setBrushDocent;

function setBrushDocentFromSelect(docentId) {
    quickAssignState.brushDocentId = docentId || null;
    if (quickAssignState.brushDocentId) {
        recordRecentDocent(quickAssignState.brushDocentId);
        autoFocusUrenbonnetje(quickAssignState.brushDocentId);
    }
    closeQuickAssignPopover();
    updateAllBrushBars();
    renderUrenbonnetje();
    document.body.classList.toggle('brush-mode-active', !!quickAssignState.brushDocentId);
}
window.setBrushDocentFromSelect = setBrushDocentFromSelect;

function clearBrushMode() {
    if (!quickAssignState.brushDocentId) return;
    quickAssignState.brushDocentId = null;
    updateAllBrushBars();
    renderUrenbonnetje();
    document.body.classList.remove('brush-mode-active');
}
window.clearBrushMode = clearBrushMode;

function renderBrushBarHtml(barId) {
    const sorted = sortDocenten(state.docenten);
    const hoursMap = getDocentHoursMap();
    const activeId = quickAssignState.brushDocentId;
    const activeDocent = activeId ? getStateIndex().docentById.get(activeId) : null;
    const activeHrs = activeDocent ? hoursMap[activeDocent.id] : null;

    const optionsHtml = sorted.map(d => {
        const hrs = hoursMap[d.id];
        const diff = hrs ? hrs.onderwijsVerschil : 0;
        const sign = diff >= 0 ? '+' : '';
        return `<option value="${d.id}" ${activeId === d.id ? 'selected' : ''}>${escapeHtml(d.naam)} (${sign}${diff.toFixed(0)}u)</option>`;
    }).join('');

    const recentPills = quickAssignState.recentDocentIds
        .map(id => getStateIndex().docentById.get(id))
        .filter(Boolean)
        .map(d => {
            const hrs = hoursMap[d.id];
            const diff = hrs ? hrs.onderwijsVerschil : 0;
            const sign = diff >= 0 ? '+' : '';
            const cls = diff >= 0 ? 'pos' : 'neg';
            const isAct = activeId === d.id;
            return `<button type="button" class="brush-recent-pill ${isAct ? 'active' : ''}" onclick="setBrushDocent('${d.id}')" title="Klik om ${escapeHtml(d.naam)} als kwast te gebruiken">
                <span>${escapeHtml(d.naam)}</span>
                <span class="brush-pill-saldo ${cls}">${sign}${diff.toFixed(0)}u</span>
            </button>`;
        }).join('');

    let activeBadge = '';
    if (activeDocent && activeHrs) {
        const sign = activeHrs.onderwijsVerschil >= 0 ? '+' : '';
        const cls = activeHrs.onderwijsVerschil >= 0 ? 'pos' : 'neg';
        const gemWk = ((activeHrs.basisKlokuren[1] + activeHrs.basisKlokuren[2] + activeHrs.basisKlokuren[3] + activeHrs.basisKlokuren[4]) / 4).toFixed(1);
        activeBadge = `
            <span class="brush-active-status">
                Kwast: <strong>${escapeHtml(activeDocent.naam)}</strong>
                <span class="brush-pill-wk">${gemWk}u/wk</span>
                <span class="brush-pill-saldo ${cls}">(${sign}${activeHrs.onderwijsVerschil.toFixed(0)}u)</span>
                <span class="brush-hint-inline">• Klik of veeg (sleep) • Shift+klik = popover</span>
            </span>
            <button type="button" class="btn-brush-off" onclick="clearBrushMode()" title="Kwast-modus uitschakelen (Esc)">✕ Uit</button>
        `;
    } else {
        activeBadge = `<span class="brush-hint-inline">👆 Klik les = koppelen • Alt+klik blokje = Urenbonnetje</span>`;
    }

    const bonnetjeOpen = !urenbonnetjeState.collapsed && state.docenten.length > 0;
    const bonnetjeBtn = state.docenten.length > 0
        ? `<button type="button" class="btn-bonnetje-toggle ${bonnetjeOpen ? 'active' : ''}" onclick="toggleUrenbonnetjeCollapsed()" title="Toon of verberg het live Urenbonnetje">🧾 Urenbonnetje</button>`
        : '';
    const lastUndo = assignmentUndoStack.length > 0 ? assignmentUndoStack[assignmentUndoStack.length - 1] : null;
    const undoBtn = lastUndo
        ? `<button type="button" class="btn-brush-undo" onclick="undoLastAssignment()" title="Ongedaan maken (Ctrl+Z): ${escapeHtml(lastUndo.label)}">↩️</button>`
        : '';

    return `
        <div class="brush-bar ${activeId ? 'is-active' : ''}" id="${barId}">
            <div class="brush-bar-left">
                <label class="brush-label">🖌️ Kwast:</label>
                <select class="brush-docent-select" onchange="setBrushDocentFromSelect(this.value)">
                    <option value="">Uit (Popover-modus)</option>
                    ${optionsHtml}
                </select>
                ${recentPills ? `<div class="brush-recent-list">${recentPills}</div>` : ''}
            </div>
            <div class="brush-bar-right">
                ${activeBadge}
                ${undoBtn}
                ${bonnetjeBtn}
            </div>
        </div>
    `;
}

function updateAllBrushBars() {
    const activeView = document.querySelector('.view.active');
    const slots = activeView
        ? activeView.querySelectorAll('.brush-bar-slot')
        : document.querySelectorAll('.brush-bar-slot');
    slots.forEach(slot => {
        const barId = slot.dataset.barId || 'brush-bar';
        slot.innerHTML = renderBrushBarHtml(barId);
    });
}

// ---- BRUSH CLICK-AND-DRAG ("VEGEN") ENGINE ----

let brushDragState = {
    active: false,
    scope: 'lesson', // 'lesson' | 'unit'
    action: 'paint', // 'paint' | 'erase'
    brushId: null,
    preSnapshot: null,
    appliedKeys: new Set(),
    changedLessons: new Map(),
    changedItems: 0,
    lastPeriodeKey: null,
    suppressNextClick: false
};

function isInsideActiveLessonGrid(el) {
    if (!el) return false;
    const activeView = document.querySelector('.view.active');
    if (!activeView) return false;
    const grid = activeView.querySelector('#klassen-curriculum-grid, #dashboard-lessen-grid');
    return !!(grid && grid.contains(el));
}

function applyBrushDragStep(el) {
    if (!brushDragState.active || !el || !isInsideActiveLessonGrid(el)) return;

    const { scope, action, brushId, appliedKeys, changedLessons } = brushDragState;
    const idx = getStateIndex();

    if (scope === 'unit') {
        const vakId = el.dataset.vakId;
        const klas = el.dataset.klas;
        const periodeKey = el.dataset.periode;
        const unitNum = parseInt(el.dataset.unitNum, 10);
        if (!vakId || !klas || !periodeKey || isNaN(unitNum)) return;

        const vak = idx.vakById.get(vakId);
        // Never paint individual units on non-splittable lessons during unit-drag
        if (!vak || vak.splitsbaar === false) return;

        const blokjeId = `${vakId}-${klas}-${periodeKey}-${unitNum}`;
        if (appliedKeys.has(blokjeId)) return;
        appliedKeys.add(blokjeId);

        const existing = idx.toewijzingByBlokjeId.get(blokjeId);
        let didChange = false;

        if (action === 'paint') {
            // Safety guardrail: only fill EMPTY units during drag (never overwrite other teachers)
            if (!existing) {
                state.toewijzingen.push({ blokjeId, docentId: brushId, periode: periodeKey });
                didChange = true;
            }
        } else if (action === 'erase') {
            // Safety guardrail: only erase THIS brush teacher's units
            if (existing && existing.docentId === brushId) {
                state.toewijzingen = state.toewijzingen.filter(t => t.blokjeId !== blokjeId);
                didChange = true;
            }
        }

        if (didChange) {
            invalidateStateIndex();
            brushDragState.changedItems++;
            brushDragState.lastPeriodeKey = periodeKey;
            const lessonKey = `${vakId}|${klas}|${periodeKey}`;
            const lessonRef = { vakId, klas, periodeKey };
            changedLessons.set(lessonKey, lessonRef);
            patchSingleUnitElementInPlace(el, vak, vakId, klas, periodeKey, action === 'paint' ? brushId : null);
            autoFocusUrenbonnetje(brushId, periodeKey);
            renderUrenbonnetje();
        }
        return;
    }

    // scope === 'lesson'
    const vakId = el.dataset.vakId;
    const klas = el.dataset.klas;
    const periodeKey = el.dataset.periode;
    if (!vakId || !klas || !periodeKey) return;

    const lessonKey = `${vakId}|${klas}|${periodeKey}`;
    if (appliedKeys.has(lessonKey)) return;
    appliedKeys.add(lessonKey);

    const vak = idx.vakById.get(vakId);
    if (!vak) return;

    const info = getLessonAssignments(vakId, klas, periodeKey);
    const isSplitsbaar = vak.splitsbaar !== false;
    let didChange = false;

    if (action === 'paint') {
        // Safety guardrail: only fill OPEN units (never overwrite another teacher's assigned units)
        if (info.openCount > 0) {
            if (!isSplitsbaar && info.assignedCount === 0) {
                applyLessonDistribution(vakId, klas, periodeKey, [{ docentId: brushId, count: info.total }]);
                didChange = true;
            } else if (isSplitsbaar) {
                const existingDist = info.byDocent.map(d => ({ docentId: d.docentId, count: d.count }));
                const forBrush = existingDist.find(d => d.docentId === brushId);
                if (forBrush) {
                    forBrush.count += info.openCount;
                } else {
                    existingDist.push({ docentId: brushId, count: info.openCount });
                }
                applyLessonDistribution(vakId, klas, periodeKey, existingDist);
                didChange = true;
            }
        }
    } else if (action === 'erase') {
        // Safety guardrail: remove ONLY brushId's units, keeping any other split teachers intact
        if (info.byDocent.some(d => d.docentId === brushId)) {
            const remainingDist = info.byDocent
                .filter(d => d.docentId !== brushId)
                .map(d => ({ docentId: d.docentId, count: d.count }));
            applyLessonDistribution(vakId, klas, periodeKey, remainingDist);
            didChange = true;
        }
    }

    if (didChange) {
        brushDragState.changedItems++;
        brushDragState.lastPeriodeKey = periodeKey;
        const lessonRef = { vakId, klas, periodeKey };
        changedLessons.set(lessonKey, lessonRef);
        patchSingleLessonDuringDrag(lessonRef, periodeKey);
    }
}

function patchSingleUnitElementInPlace(el, vak, vakId, klas, periodeKey, newDocentId) {
    const idx = getStateIndex();
    const docent = newDocentId ? idx.docentById.get(newDocentId) : null;
    const afk = docent ? (docent.naam || '').substring(0, 3).toLowerCase() : '+';
    const isFilled = !!docent;

    el.dataset.docentId = newDocentId || '';
    el.textContent = afk;

    if (el.classList.contains('klas-unit-box')) {
        el.classList.toggle('filled', isFilled);
        el.classList.toggle('open', !isFilled);
        el.style.background = isFilled ? vak.kleur : '';
        el.style.borderColor = isFilled ? vak.kleur : '';

        // Update parent card status badge in-place without detaching sibling unit boxes
        const card = el.closest('.klas-les-card');
        if (card) {
            const info = getLessonAssignments(vakId, klas, periodeKey);
            card.classList.remove('status-empty', 'status-partial', 'status-complete');
            card.classList.add(`status-${info.status}`);
            const statusEl = card.querySelector('.klas-les-status');
            if (statusEl) {
                if (info.status === 'empty') {
                    statusEl.innerHTML = `<span class="klas-les-badge open">+ Koppel (${info.total}e)</span>`;
                } else if (info.status === 'partial') {
                    const names = info.byDocent.map(d => `${escapeHtml(d.docent?.naam || '?')} (${d.count})`).join(', ');
                    statusEl.innerHTML = `<span class="klas-les-assigned-names">${names}</span> <span class="klas-les-badge partial">${info.openCount} open</span>`;
                } else {
                    const names = info.byDocent.map(d =>
                        info.byDocent.length > 1
                            ? `${escapeHtml(d.docent?.naam || '?')} (${d.count})`
                            : escapeHtml(d.docent?.naam || '?')
                    ).join(' • ');
                    statusEl.innerHTML = `<span class="klas-les-badge complete">✓ ${names}</span>`;
                }
            }
        }
    } else if (el.classList.contains('lessen-eenheid')) {
        el.classList.toggle('geselecteerd', isFilled);
        el.classList.toggle('beschikbaar', !isFilled);
        el.style.background = isFilled ? vak.kleur : 'rgba(245, 158, 11, 0.12)';
        el.style.borderColor = vak.kleur;

        const row = el.closest('.lessen-vak-row');
        if (row) {
            const info = getLessonAssignments(vakId, klas, periodeKey);
            row.classList.toggle('has-open', info.openCount > 0);
            row.classList.toggle('all-done', info.openCount === 0);
        }
    }

    if (typeof applyDocentHighlightToDOM === 'function') applyDocentHighlightToDOM();
}

function patchSingleLessonDuringDrag(lessonRef, periodeKey) {
    const activeView = document.querySelector('.view.active')?.id;
    // forceInPlace = true prevents rows from jumping under the cursor when "onlyOpen" is active
    if (activeView === 'view-klassen') {
        patchKlassenViewLessons([lessonRef], true);
    } else if (activeView === 'view-dashboard' && dashboardState.currentNiveau === 1) {
        patchDashboardLessenLessons([lessonRef], true);
    }
    autoFocusUrenbonnetje(brushDragState.brushId, periodeKey);
    renderUrenbonnetje();
}

function startBrushDrag(event) {
    if (event.button !== 0) return;
    if (!quickAssignState.brushDocentId) return;
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    if (quickAssignState.isOpen || !canUserEdit()) return;

    const unitEl = event.target.closest?.('.klas-unit-box, .lessen-eenheid');
    const lessonEl = event.target.closest?.('.klas-les-card, .lessen-vak-row.clickable');
    const hitEl = unitEl || lessonEl;
    if (!hitEl || !isInsideActiveLessonGrid(hitEl)) return;

    const idx = getStateIndex();
    const brushId = quickAssignState.brushDocentId;
    let scope = 'lesson';
    let targetEl = lessonEl || hitEl;

    if (unitEl) {
        const uVak = idx.vakById.get(unitEl.dataset.vakId);
        if (uVak && uVak.splitsbaar !== false) {
            scope = 'unit';
            targetEl = unitEl;
        }
    }

    let action = null;
    if (scope === 'unit') {
        const blokjeId = `${targetEl.dataset.vakId}-${targetEl.dataset.klas}-${targetEl.dataset.periode}-${targetEl.dataset.unitNum}`;
        const existing = idx.toewijzingByBlokjeId.get(blokjeId);
        if (!existing) {
            action = 'paint';
        } else if (existing.docentId === brushId) {
            action = 'erase';
        } else {
            // Owned by another teacher: let normal single-click handler decide
            return;
        }
    } else {
        const vakId = targetEl.dataset.vakId;
        const klas = targetEl.dataset.klas;
        const periodeKey = targetEl.dataset.periode;
        const vak = idx.vakById.get(vakId);
        if (!vak) return;
        const info = getLessonAssignments(vakId, klas, periodeKey);
        const isSplitsbaar = vak.splitsbaar !== false;

        if (info.byDocent.length === 1 && info.byDocent[0].docentId === brushId && info.openCount === 0) {
            action = 'erase';
        } else if (info.openCount > 0 && (isSplitsbaar || info.assignedCount === 0)) {
            action = 'paint';
        } else {
            // Fully owned by another teacher or split with 0 open -> let normal click handler run
            return;
        }
    }

    event.preventDefault(); // Prevent accidental text selection while dragging

    brushDragState.active = true;
    brushDragState.scope = scope;
    brushDragState.action = action;
    brushDragState.brushId = brushId;
    brushDragState.preSnapshot = captureUndoSnapshot();
    brushDragState.appliedKeys = new Set();
    brushDragState.changedLessons = new Map();
    brushDragState.changedItems = 0;
    brushDragState.lastPeriodeKey = null;
    brushDragState.suppressNextClick = true;

    document.body.classList.add('brush-dragging');
    document.addEventListener('mousemove', continueBrushDrag);
    applyBrushDragStep(targetEl);
}

function continueBrushDrag(event) {
    if (!brushDragState.active) return;
    if (typeof event.buttons === 'number' && event.buttons === 0) {
        finishBrushDrag();
        return;
    }

    const rawTarget = (event.target && event.target !== document)
        ? event.target
        : document.elementFromPoint(event.clientX, event.clientY);
    if (!rawTarget || !rawTarget.closest) return;

    const hitEl = brushDragState.scope === 'unit'
        ? rawTarget.closest('.klas-unit-box, .lessen-eenheid')
        : rawTarget.closest('.klas-les-card, .lessen-vak-row.clickable');

    if (hitEl) {
        applyBrushDragStep(hitEl);
    }
}

function finishBrushDrag() {
    if (!brushDragState.active) return;

    const { scope, action, brushId, preSnapshot, changedItems, lastPeriodeKey, changedLessons } = brushDragState;
    brushDragState.active = false;
    document.removeEventListener('mousemove', continueBrushDrag);
    document.body.classList.remove('brush-dragging');

    // Suppress the synthetic click event fired right after mouseup, then clear immediately
    setTimeout(() => {
        brushDragState.suppressNextClick = false;
    }, 0);

    if (changedItems > 0) {
        const docent = getStateIndex().docentById.get(brushId);
        const docentNaam = docent?.naam || '';
        const itemWord = scope === 'unit'
            ? (changedItems === 1 ? 'eenheid' : 'eenheden')
            : (changedItems === 1 ? 'les' : 'lessen');
        const label = action === 'paint'
            ? `${changedItems} ${itemWord} → ${docentNaam}`
            : `${changedItems} ${itemWord} gewist (${docentNaam})`;

        pushUndoSnapshot(label, preSnapshot);
        recordRecentDocent(brushId);
        autoFocusUrenbonnetje(brushId, lastPeriodeKey);
        saveToLocalStorage();
        updateAllBrushBars();

        // Sync percentages / hide newly completed rows when "Alleen openstaand" is active
        const activeView = document.querySelector('.view.active')?.id;
        const touchedList = Array.from(changedLessons.values());
        if (activeView === 'view-klassen') {
            if (klassenState.onlyOpen) {
                renderKlassenCurriculum();
            } else if (scope === 'unit') {
                patchKlassenViewLessons(touchedList, false);
            }
        } else if (activeView === 'view-dashboard' && dashboardState.currentNiveau === 1) {
            if (dashboardState.onlyOpen) {
                renderDashboardLessen();
            } else if (scope === 'unit') {
                patchDashboardLessenLessons(touchedList, false);
            }
        }
        renderUrenbonnetje();

        if (changedItems > 1) {
            const msg = action === 'paint'
                ? `🖌️ ${changedItems} ${itemWord} gekoppeld aan ${docentNaam}`
                : `🧹 ${changedItems} ${itemWord} gewist`;
            showToast(msg, { undoable: true });
        }
    }
}

// ---- CLICK HANDLERS FOR LESSONS & UNITS (shared by Klassen & Dashboard) ----

function handleLessonQuickClick(event, el) {
    if (event) event.stopPropagation();
    if (brushDragState.suppressNextClick) return;
    if (!canUserEdit()) return;

    const vakId = el.dataset.vakId;
    const klas = el.dataset.klas;
    const periodeKey = el.dataset.periode;
    if (!vakId || !klas || !periodeKey) return;

    if (state.docenten.length === 0) {
        alert('Voeg eerst teamleden toe onder het tabblad Teamleden.');
        return;
    }

    // If Brush Mode is active and Shift is NOT held, apply brush directly!
    if (quickAssignState.brushDocentId && !event?.shiftKey) {
        const idx = getStateIndex();
        const vak = idx.vakById.get(vakId);
        if (!vak) return;
        const brushId = quickAssignState.brushDocentId;
        const brushDocent = idx.docentById.get(brushId);
        const info = getLessonAssignments(vakId, klas, periodeKey);
        const isSplitsbaar = vak.splitsbaar !== false;

        // If already 100% assigned to brush docent -> toggle off (clear)
        if (info.byDocent.length === 1 && info.byDocent[0].docentId === brushId && info.openCount === 0) {
            pushUndoSnapshot(`Wis ${vak.naam} (${klas} ${periodeKey})`);
            applyLessonDistribution(vakId, klas, periodeKey, []);
            refreshAfterQuickAssign([{ vakId, klas, periodeKey }]);
            return;
        }

        // Non-splittable or empty -> assign whole lesson to brush docent
        if (!isSplitsbaar || info.assignedCount === 0) {
            pushUndoSnapshot(`${vak.naam} (${klas} ${periodeKey}) → ${brushDocent?.naam || ''}`);
            applyLessonDistribution(vakId, klas, periodeKey, [{ docentId: brushId, count: info.total }]);
            refreshAfterQuickAssign([{ vakId, klas, periodeKey }]);
            return;
        }

        // Splittable & partially open -> fill remaining open units with brush docent!
        if (info.openCount > 0) {
            pushUndoSnapshot(`${vak.naam} (${klas} ${periodeKey}) → ${brushDocent?.naam || ''}`);
            const existingDist = info.byDocent.map(d => ({ docentId: d.docentId, count: d.count }));
            const existingForBrush = existingDist.find(d => d.docentId === brushId);
            if (existingForBrush) {
                existingForBrush.count += info.openCount;
            } else {
                existingDist.push({ docentId: brushId, count: info.openCount });
            }
            applyLessonDistribution(vakId, klas, periodeKey, existingDist);
            refreshAfterQuickAssign([{ vakId, klas, periodeKey }]);
            return;
        }

        // Splittable & fully assigned to 1 other docent -> reassign to brush docent
        if (info.byDocent.length === 1) {
            pushUndoSnapshot(`${vak.naam} (${klas} ${periodeKey}) → ${brushDocent?.naam || ''}`);
            applyLessonDistribution(vakId, klas, periodeKey, [{ docentId: brushId, count: info.total }]);
            refreshAfterQuickAssign([{ vakId, klas, periodeKey }]);
            return;
        }

        // Already split across multiple docents -> open popover to avoid accidental overwrite
        openLessonQuickAssign(vakId, klas, periodeKey, el);
        return;
    }

    openLessonQuickAssign(vakId, klas, periodeKey, el);
}
window.handleLessonQuickClick = handleLessonQuickClick;

function handleUnitQuickClick(event, el) {
    if (brushDragState.suppressNextClick) {
        if (event) event.stopPropagation();
        return;
    }
    if (!canUserEdit()) return;
    // Alt+click on an assigned unit -> inspect that teacher in the Urenbonnetje!
    if (event?.altKey && el.dataset.docentId) {
        event.stopPropagation();
        if (typeof openUrenbonnetjeForDocent === 'function') {
            openUrenbonnetjeForDocent(el.dataset.docentId, el.dataset.periode);
        }
        return;
    }
    // In brush mode on a splittable lesson (without Shift), paint/toggle this exact single unit!
    if (quickAssignState.brushDocentId && !event?.shiftKey) {
        const vakId = el.dataset.vakId;
        const klas = el.dataset.klas;
        const periodeKey = el.dataset.periode;
        const unitNum = parseInt(el.dataset.unitNum, 10);
        const idx = getStateIndex();
        const vak = idx.vakById.get(vakId);
        if (vak && vak.splitsbaar !== false && !isNaN(unitNum)) {
            event.stopPropagation();
            const blokjeId = `${vakId}-${klas}-${periodeKey}-${unitNum}`;
            const brushId = quickAssignState.brushDocentId;
            const brushDocent = idx.docentById.get(brushId);
            const existing = idx.toewijzingByBlokjeId.get(blokjeId);
            pushUndoSnapshot(`Eenheid ${vak.naam} (${klas} ${periodeKey}) → ${brushDocent?.naam || ''}`);
            if (existing && existing.docentId === brushId) {
                state.toewijzingen = state.toewijzingen.filter(t => t.blokjeId !== blokjeId);
            } else {
                state.toewijzingen = state.toewijzingen.filter(t => t.blokjeId !== blokjeId);
                state.toewijzingen.push({ blokjeId, docentId: brushId, periode: periodeKey });
                recordRecentDocent(brushId);
            }
            invalidateStateIndex();
            if (typeof autoFocusUrenbonnetje === 'function') {
                autoFocusUrenbonnetje(brushId, periodeKey);
            }
            refreshAfterQuickAssign([{ vakId, klas, periodeKey }]);
            return;
        }
    }
    // Otherwise let it open the lesson popover cleanly
    const parentRow = el.closest('[data-vak-id][data-klas][data-periode]') || el;
    handleLessonQuickClick(event, parentRow);
}
window.handleUnitQuickClick = handleUnitQuickClick;

// ---- LESSON QUICK-ASSIGN POPOVER ----

function openLessonQuickAssign(vakId, klas, periodeKey, anchorEl) {
    const vak = state.vakken.find(v => v.id === vakId);
    if (!vak) return;

    const info = getLessonAssignments(vakId, klas, periodeKey);
    const isSplitsbaar = vak.splitsbaar !== false && info.total > 1;

    quickAssignState.isOpen = true;
    quickAssignState.type = 'lesson';
    quickAssignState.vakId = vakId;
    quickAssignState.klas = klas;
    quickAssignState.periodeKey = periodeKey;
    quickAssignState.anchorEl = anchorEl;
    quickAssignState.searchQuery = '';
    quickAssignState.highlightedIndex = 0;

    // Highlight active period in Urenbonnetje (and auto-focus existing docent if single & unpinned)
    urenbonnetjeState.activePeriodeKey = periodeKey;
    if (info.byDocent.length === 1 && !urenbonnetjeState.pinned) {
        urenbonnetjeState.docentId = info.byDocent[0].docentId;
    }

    // Auto-detect whether to open in split mode or single-docent mode
    if (isSplitsbaar && (info.byDocent.length >= 2 || (info.byDocent.length === 1 && info.openCount > 0))) {
        quickAssignState.mode = 'split';
        quickAssignState.slots = info.byDocent.map(d => ({ docentId: d.docentId, count: d.count }));
        if (info.openCount > 0) {
            quickAssignState.slots.push({ docentId: null, count: info.openCount });
            quickAssignState.activeSlotIndex = quickAssignState.slots.length - 1;
        } else {
            quickAssignState.activeSlotIndex = 0;
        }
    } else {
        quickAssignState.mode = 'single';
        quickAssignState.slots = [{
            docentId: info.byDocent[0]?.docentId || null,
            count: info.total
        }];
        quickAssignState.activeSlotIndex = 0;
    }

    renderQuickAssignPopover(true);
    renderUrenbonnetje();
}
window.openLessonQuickAssign = openLessonQuickAssign;

function openTaskQuickAssign(taakId, anchorEl, event) {
    if (event) event.stopPropagation();
    if (!canUserEdit()) return;
    const taak = state.taken.find(t => t.id === taakId);
    if (!taak) return;

    if (taak.voorIedereen) {
        showToast('Deze taak geldt automatisch voor alle teamleden.');
        return;
    }

    if (state.docenten.length === 0) {
        alert('Voeg eerst teamleden toe onder het tabblad Teamleden.');
        return;
    }

    quickAssignState.isOpen = true;
    quickAssignState.type = 'task';
    quickAssignState.taakId = taakId;
    quickAssignState.anchorEl = anchorEl;
    quickAssignState.searchQuery = '';
    quickAssignState.highlightedIndex = 0;

    renderQuickAssignPopover(true);
}
window.openTaskQuickAssign = openTaskQuickAssign;

function closeQuickAssignPopover() {
    const popover = document.getElementById('quick-assign-popover');
    if (popover) {
        popover.style.display = 'none';
        popover.innerHTML = '';
    }
    quickAssignState.isOpen = false;
    quickAssignState.anchorEl = null;
}
window.closeQuickAssignPopover = closeQuickAssignPopover;

function positionQuickAssignPopover(anchorEl, cachedRect = null) {
    const popover = document.getElementById('quick-assign-popover');
    if (!popover) return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;

    // Measure anchor BEFORE toggling popover display if not already cached
    const rect = cachedRect || (anchorEl && document.body.contains(anchorEl) ? anchorEl.getBoundingClientRect() : null);

    // Show synchronously before browser paints so offsetWidth/offsetHeight can be measured
    popover.style.display = 'block';
    const popW = popover.offsetWidth || 430;
    const popH = popover.offsetHeight || 440;

    let left = Math.round((vw - popW) / 2);
    let top = Math.round((vh - popH) / 2);

    if (rect) {
        // Prefer below the anchor; if not enough space below, place above; else to the side
        if (rect.bottom + popH + margin <= vh) {
            top = rect.bottom + 6;
            left = rect.left;
        } else if (rect.top - popH - margin >= 0) {
            top = rect.top - popH - 6;
            left = rect.left;
        } else {
            top = Math.max(margin, Math.min(rect.top, vh - popH - margin));
            left = (rect.right + popW + margin <= vw) ? rect.right + 8 : rect.left - popW - 8;
        }
    }

    left = Math.max(margin, Math.min(left, vw - popW - margin));
    top = Math.max(margin, Math.min(top, vh - popH - margin));

    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
}

function getFilteredQuickAssignDocenten() {
    const q = (quickAssignState.searchQuery || '').trim().toLowerCase();
    const sorted = sortDocenten(state.docenten);
    if (!q) return sorted;
    return sorted.filter(d => {
        const naam = (d.naam || '').toLowerCase();
        const type = (d.docenttype || '').toLowerCase();
        return naam.includes(q) || type.includes(q);
    });
}

function renderQuickAssignPopover(reposition = false) {
    const popover = document.getElementById('quick-assign-popover');
    if (!popover || !quickAssignState.isOpen) return;

    // Capture anchor rect BEFORE mutating DOM to avoid read-after-write layout thrashing
    const cachedRect = (reposition && quickAssignState.anchorEl && document.body.contains(quickAssignState.anchorEl))
        ? quickAssignState.anchorEl.getBoundingClientRect()
        : null;

    if (quickAssignState.type === 'task') {
        renderTaskQuickAssignContent(popover);
    } else {
        renderLessonQuickAssignContent(popover);
    }

    if (reposition) {
        positionQuickAssignPopover(quickAssignState.anchorEl, cachedRect);
    }

    // Focus search input cleanly without scrolling page
    const searchInput = document.getElementById('qa-search-input');
    if (searchInput) {
        searchInput.focus({ preventScroll: true });
        searchInput.setSelectionRange(searchInput.value.length, searchInput.value.length);
    }
}

function renderLessonQuickAssignContent(popover) {
    const { vakId, klas, periodeKey, mode, slots, activeSlotIndex, applyToEmptyPeriods } = quickAssignState;
    const vak = state.vakken.find(v => v.id === vakId);
    if (!vak) {
        closeQuickAssignPopover();
        return;
    }

    const total = getVakUnitCount(vak, periodeKey);
    const isSplitsbaar = vak.splitsbaar !== false && total > 1;
    const isBasis = periodeKey.startsWith('P');
    const impactHrs = calcLessonImpactHours(vak, periodeKey, total);
    const info = getLessonAssignments(vakId, klas, periodeKey);

    // Visual preview strip of the N units
    const previewUnits = [];
    if (mode === 'split') {
        slots.forEach((slot, sIdx) => {
            const docent = slot.docentId ? state.docenten.find(d => d.id === slot.docentId) : null;
            const label = docent ? (docent.naam || '').substring(0, 3).toLowerCase() : `D${sIdx + 1}`;
            const isAct = sIdx === activeSlotIndex;
            for (let i = 0; i < slot.count; i++) {
                previewUnits.push(`<span class="qa-unit-pill ${docent ? 'filled' : 'open'} ${isAct ? 'active-slot' : ''}" style="${docent ? `background:${vak.kleur}` : ''}">${escapeHtml(label)}</span>`);
            }
        });
        const allocated = slots.reduce((s, x) => s + x.count, 0);
        for (let i = allocated; i < total; i++) {
            previewUnits.push(`<span class="qa-unit-pill empty">·</span>`);
        }
    } else {
        info.units.forEach(u => {
            const docent = u.docentId ? state.docenten.find(d => d.id === u.docentId) : null;
            const label = docent ? (docent.naam || '').substring(0, 3).toLowerCase() : '·';
            previewUnits.push(`<span class="qa-unit-pill ${docent ? 'filled' : 'empty'}" style="${docent ? `background:${vak.kleur}` : ''}">${escapeHtml(label)}</span>`);
        });
    }

    // Split presets row (only for splittable lessons with > 1 unit)
    let splitControlsHtml = '';
    if (isSplitsbaar) {
        const presets = generateSplitPresets(total);
        const currentPattern = mode === 'split' ? slots.map(s => s.count).join('+') : 'single';
        const presetBtns = presets.map(arr => {
            const pat = arr.join('+');
            const isAct = mode === 'split' && currentPattern === pat;
            return `<button type="button" class="qa-preset-btn ${isAct ? 'active' : ''}" onclick="qaApplySplitPreset([${arr.join(',')}])">${pat}</button>`;
        }).join('');

        splitControlsHtml = `
            <div class="qa-split-bar">
                <span class="qa-split-label">Verdeling:</span>
                <div class="qa-preset-group">
                    <button type="button" class="qa-preset-btn ${mode === 'single' ? 'active' : ''}" onclick="qaSetSingleMode()">1 docent (${total})</button>
                    ${presetBtns}
                    <button type="button" class="qa-preset-btn" onclick="qaStartCustomSplit()" title="Zelf aantal eenheden per docent instellen">+ Aangepast</button>
                </div>
            </div>
        `;
    }

    // Active split slots editor
    let splitSlotsHtml = '';
    if (isSplitsbaar && mode === 'split') {
        const usedTotal = slots.reduce((sum, s) => sum + s.count, 0);
        const unallocated = Math.max(0, total - usedTotal);

        const slotRows = slots.map((slot, idx) => {
            const docent = slot.docentId ? state.docenten.find(d => d.id === slot.docentId) : null;
            const isAct = idx === activeSlotIndex;
            const slotHours = (slot.count * 0.5).toFixed(1);
            return `
                <div class="qa-slot-row ${isAct ? 'active' : ''}" onclick="qaSelectSlot(${idx})">
                    <span class="qa-slot-index">Deel ${idx + 1}</span>
                    <div class="qa-slot-stepper" onclick="event.stopPropagation()">
                        <button type="button" class="qa-step-btn" onclick="qaAdjustSlotCount(${idx}, -1)" ${slot.count <= 1 ? 'disabled' : ''}>−</button>
                        <span class="qa-slot-count">${slot.count}</span>
                        <button type="button" class="qa-step-btn" onclick="qaAdjustSlotCount(${idx}, 1)" ${slot.count >= total ? 'disabled' : ''}>+</button>
                    </div>
                    <span class="qa-slot-hours">${slotHours}u</span>
                    <span class="qa-slot-docent ${docent ? 'assigned' : 'unassigned'}">
                        ${docent ? escapeHtml(docent.naam) : '← kies docent hieronder'}
                    </span>
                    ${slots.length > 1 ? `<button type="button" class="qa-slot-remove" onclick="event.stopPropagation(); qaRemoveSlot(${idx})" title="Deel verwijderen">×</button>` : ''}
                </div>
            `;
        }).join('');

        splitSlotsHtml = `
            <div class="qa-slots-container">
                ${slotRows}
                <div class="qa-slots-summary">
                    <span>Verdeeld: <strong>${usedTotal}/${total}</strong> eenheden${unallocated > 0 ? ` <span class="qa-open-badge">(${unallocated} open)</span>` : ''}</span>
                    ${unallocated > 0 ? `<button type="button" class="qa-add-slot-btn" onclick="qaAddSlotForRemaining()">+ Docent voor ${unallocated} open</button>` : ''}
                </div>
            </div>
        `;
    }

    // Check if other basisweken periods exist for "Doortrekken P1-P4"
    const otherPeriodsCount = isBasis
        ? [1, 2, 3, 4].filter(p => `P${p}` !== periodeKey && (vak.periodes?.[p] || 0) > 0).length
        : 0;

    let copyControlsHtml = '';
    if (isBasis && otherPeriodsCount > 0) {
        copyControlsHtml = `
            <div class="qa-copy-row">
                <label class="qa-copy-check">
                    <input type="checkbox" ${applyToEmptyPeriods ? 'checked' : ''} onchange="qaToggleApplyEmptyPeriods(this.checked)">
                    <span>Direct ook naar lege periodes (P1–P4)</span>
                </label>
                ${info.assignedCount > 0 ? `
                    <button type="button" class="qa-copy-now-btn" onclick="qaCopyToOtherPeriods()" title="Kopieer huidige verdeling naar alle andere periodes van dit vak in ${escapeHtml(klas)}">
                        ↻ Kopieer P1–P4
                    </button>
                ` : ''}
            </div>
        `;
    }

    const pickHint = (mode === 'split')
        ? `Kies docent voor <strong>Deel ${activeSlotIndex + 1}</strong> (${slots[activeSlotIndex]?.count || 0} eenh.):`
        : `Kies 1 teamlid voor alle <strong>${total} eenheden</strong>:`;

    popover.innerHTML = `
        <div class="qa-header" style="border-left: 4px solid ${vak.kleur}">
            <div class="qa-header-info">
                <div class="qa-title">
                    <span>${escapeHtml(vak.naam)}</span>
                    <span class="qa-badge-split">${vak.splitsbaar !== false ? '✂️ Splitsbaar' : '🔒 Niet splitsbaar'}</span>
                </div>
                <div class="qa-subtitle">
                    <strong>${escapeHtml(klas)}</strong> • ${escapeHtml(periodeKey)} • ${total} eenh. (${(total * 0.5).toFixed(1)}u/wk • ${impactHrs.toFixed(1)}u incl. VZNZ)
                </div>
            </div>
            <button type="button" class="qa-close" onclick="closeQuickAssignPopover()" title="Sluiten (Esc)">×</button>
        </div>

        <div class="qa-preview-strip">${previewUnits.join('')}</div>

        ${splitControlsHtml}
        ${splitSlotsHtml}

        <div class="qa-picker-section">
            <div class="qa-picker-hint">${pickHint}</div>
            <input type="text" id="qa-search-input" class="qa-search-input"
                   placeholder="🔎 Typ afkorting of docenttype + Enter..."
                   value="${escapeHtml(quickAssignState.searchQuery)}"
                   autocomplete="off"
                   oninput="qaHandleSearchInput(this.value)"
                   onkeydown="qaHandleSearchKeydown(event)">
            <div id="qa-docent-list" class="qa-docent-list">
                ${renderQuickAssignDocentChipsHtml()}
            </div>
            <div id="qa-impact-strip" class="qa-impact-strip">
                ${renderQaImpactStripHtml()}
            </div>
        </div>

        ${copyControlsHtml}

        <div class="qa-footer">
            <button type="button" class="qa-btn-clear" onclick="qaClearLesson()" ${info.assignedCount === 0 ? 'disabled' : ''}>
                🗑️ Wis les
            </button>
            <button type="button" class="qa-btn-done" onclick="closeQuickAssignPopover()">
                ${mode === 'split' ? '✓ Klaar' : 'Sluiten'}
            </button>
        </div>
    `;
}

function renderQuickAssignDocentChipsHtml() {
    const filtered = getFilteredQuickAssignDocenten();
    if (filtered.length === 0) {
        return '<div class="qa-empty">Geen teamleden gevonden</div>';
    }

    const hoursMap = getDocentHoursMap();
    const isTask = quickAssignState.type === 'task';
    const periodeKey = quickAssignState.periodeKey || '';
    const isOW = periodeKey.startsWith('OW');
    const pNum = !isTask && !isOW ? parseInt(periodeKey.replace('P', ''), 10) : 0;
    const owNum = !isTask && isOW ? parseInt(periodeKey.substring(2), 10) : 0;

    let assignedSet = new Set();

    if (isTask) {
        const dtSet = getStateIndex().docentTakenSet;
        state.docenten.forEach(d => {
            if (dtSet.has(`${d.id}|${quickAssignState.taakId}`)) assignedSet.add(d.id);
        });
    } else if (quickAssignState.mode === 'split') {
        const curSlot = quickAssignState.slots[quickAssignState.activeSlotIndex];
        if (curSlot?.docentId) assignedSet.add(curSlot.docentId);
    } else {
        const info = getLessonAssignments(quickAssignState.vakId, quickAssignState.klas, quickAssignState.periodeKey);
        if (info.byDocent.length === 1 && info.openCount === 0) {
            assignedSet.add(info.byDocent[0].docentId);
        }
    }

    if (quickAssignState.highlightedIndex >= filtered.length) {
        quickAssignState.highlightedIndex = 0;
    }

    return filtered.map((d, idx) => {
        const hrs = hoursMap[d.id];
        const saldo = isTask ? (hrs?.takenVerschil ?? 0) : (hrs?.onderwijsVerschil ?? 0);
        const sign = saldo >= 0 ? '+' : '';
        const saldoCls = saldo >= 0 ? 'pos' : 'neg';
        const isAssigned = assignedSet.has(d.id);
        const isHighlighted = idx === quickAssignState.highlightedIndex;
        const typeText = d.docenttype ? `<span class="qa-chip-type">${escapeHtml(d.docenttype)}</span>` : '';

        let wkBadge = '';
        if (!isTask && hrs) {
            const wkVal = isOW ? (hrs.owKlokuren?.[owNum] || 0) : (hrs.basisKlokuren?.[pNum] || 0);
            const unitSuffix = isOW ? 'u' : 'u/wk';
            const wkTitle = isOW
                ? `Huidige lesuren in ${periodeKey} (klokuren)`
                : `Huidige lesuren per basisweek in ${periodeKey} (klokuren)`;
            wkBadge = `<span class="qa-chip-wk" title="${wkTitle}">${wkVal.toFixed(1)}${unitSuffix}</span>`;
        }

        return `
            <button type="button"
                    class="qa-docent-chip ${isAssigned ? 'assigned' : ''} ${isHighlighted ? 'highlighted' : ''}"
                    data-docent-id="${d.id}"
                    data-idx="${idx}"
                    onclick="qaPickDocent('${d.id}')"
                    onmouseenter="qaHoverChip(${idx}, '${d.id}')">
                <span class="qa-chip-name">${isAssigned ? '✓ ' : ''}${escapeHtml(d.naam)}${typeText}</span>
                <span class="qa-chip-metrics">
                    ${wkBadge}
                    <span class="qa-chip-saldo ${saldoCls}" title="${isTask ? 'Resterend taakuren-saldo' : 'Resterend onderwijsuren-saldo'}">${sign}${saldo.toFixed(0)}u</span>
                </span>
            </button>
        `;
    }).join('');
}

function renderQaImpactStripHtml(previewDocentId = null) {
    if (quickAssignState.type !== 'lesson') return '';
    const filtered = getFilteredQuickAssignDocenten();
    const targetDocent = previewDocentId
        ? getStateIndex().docentById.get(previewDocentId)
        : (filtered[quickAssignState.highlightedIndex] || filtered[0]);
    if (!targetDocent) return '';

    const idx = getStateIndex();
    const hrs = idx.docentStatsById.get(targetDocent.id);
    const vak = idx.vakById.get(quickAssignState.vakId);
    if (!hrs || !vak) return '';

    const { klas, periodeKey, mode, slots, activeSlotIndex, applyToEmptyPeriods } = quickAssignState;
    const isOW = periodeKey.startsWith('OW');
    const info = getLessonAssignments(vak.id, klas, periodeKey);

    // Calculate net delta units for this docent in the active period
    const existingUnitsForDocent = info.byDocent.find(b => b.docentId === targetDocent.id)?.count || 0;
    let deltaUnitsCurrent = 0;
    if (mode === 'single') {
        deltaUnitsCurrent = info.total - existingUnitsForDocent;
    } else {
        const curSlot = slots[activeSlotIndex];
        if (curSlot) {
            deltaUnitsCurrent = (curSlot.docentId === targetDocent.id) ? 0 : curSlot.count;
        }
    }

    // Track weekly hour deltas per period + total VZNZ onderwijs delta
    const deltaBasisKlok = { 1: 0, 2: 0, 3: 0, 4: 0 };
    let deltaOwKlok = 0;
    let deltaOnderwijs = 0;

    if (isOW) {
        deltaOwKlok = deltaUnitsCurrent * 0.5;
        deltaOnderwijs += calcLessonImpactHours(vak, periodeKey, Math.max(0, deltaUnitsCurrent))
            - (deltaUnitsCurrent < 0 ? calcLessonImpactHours(vak, periodeKey, -deltaUnitsCurrent) : 0);
    } else {
        const pNum = parseInt(periodeKey.replace('P', ''), 10);
        deltaBasisKlok[pNum] = deltaUnitsCurrent * 0.5;
        deltaOnderwijs += (deltaUnitsCurrent >= 0 ? 1 : -1) * calcLessonImpactHours(vak, periodeKey, Math.abs(deltaUnitsCurrent));

        if (applyToEmptyPeriods && mode === 'single') {
            for (let p = 1; p <= 4; p++) {
                if (p === pNum) continue;
                const pUnits = vak.periodes?.[p] || 0;
                if (pUnits <= 0) continue;
                const pInfo = getLessonAssignments(vak.id, klas, `P${p}`);
                if (pInfo.assignedCount === 0) {
                    deltaBasisKlok[p] = pUnits * 0.5;
                    deltaOnderwijs += calcLessonImpactHours(vak, `P${p}`, pUnits);
                }
            }
        }
    }

    const oldSaldo = hrs.onderwijsVerschil;
    const newSaldo = oldSaldo - deltaOnderwijs;
    const newSign = newSaldo >= 0 ? '+' : '';
    const newCls = newSaldo >= 0 ? 'pos' : 'neg';

    let periodParts = '';
    if (isOW) {
        const owNum = parseInt(periodeKey.substring(2), 10);
        const curOw = hrs.owKlokuren?.[owNum] || 0;
        const nextOw = Math.max(0, curOw + deltaOwKlok);
        periodParts = deltaOwKlok !== 0
            ? `<span class="qa-imp-p changed">${periodeKey}: ${curOw.toFixed(1)}→<strong>${nextOw.toFixed(1)}u</strong></span>`
            : `<span class="qa-imp-p active">${periodeKey}: <strong>${curOw.toFixed(1)}u</strong></span>`;
    } else {
        const activeP = parseInt(periodeKey.replace('P', ''), 10);
        periodParts = [1, 2, 3, 4].map(p => {
            const cur = hrs.basisKlokuren?.[p] || 0;
            const d = deltaBasisKlok[p] || 0;
            const next = Math.max(0, cur + d);
            if (d !== 0) {
                return `<span class="qa-imp-p changed">P${p}: ${cur.toFixed(1)}→<strong>${next.toFixed(1)}u</strong></span>`;
            }
            return `<span class="qa-imp-p ${p === activeP ? 'active' : ''}">P${p}: ${cur.toFixed(1)}u</span>`;
        }).join('');
    }

    const saldoPart = Math.abs(deltaOnderwijs) >= 0.05
        ? `<span class="qa-imp-saldo ${newCls}">Saldo: ${oldSaldo >= 0 ? '+' : ''}${oldSaldo.toFixed(0)}→<strong>${newSign}${newSaldo.toFixed(0)}u</strong></span>`
        : `<span class="qa-imp-saldo ${newCls}">Saldo: <strong>${newSign}${newSaldo.toFixed(0)}u</strong></span>`;

    return `
        <div class="qa-impact-inner">
            <span class="qa-imp-name">🧾 ${escapeHtml(targetDocent.naam)}</span>
            <div class="qa-imp-periods">${periodParts}</div>
            ${saldoPart}
        </div>
    `;
}

function qaHoverChip(idx, docentId) {
    quickAssignState.highlightedIndex = idx;
    const listEl = document.getElementById('qa-docent-list');
    if (listEl) {
        const chips = listEl.querySelectorAll('.qa-docent-chip');
        chips.forEach((chip, i) => chip.classList.toggle('highlighted', i === idx));
    }
    const strip = document.getElementById('qa-impact-strip');
    if (strip && quickAssignState.type === 'lesson') {
        strip.innerHTML = renderQaImpactStripHtml(docentId);
    }
}
window.qaHoverChip = qaHoverChip;

function renderTaskQuickAssignContent(popover) {
    const taak = state.taken.find(t => t.id === quickAssignState.taakId);
    if (!taak) {
        closeQuickAssignPopover();
        return;
    }

    const totaalUren = Object.values(taak.urenPerPeriode || {}).reduce((a, b) => a + b, 0);
    const assignedIds = state.docentTaken.filter(dt => dt.taakId === taak.id).map(dt => dt.docentId);
    const assignedDocenten = assignedIds.map(id => state.docenten.find(d => d.id === id)).filter(Boolean);

    let constraintBadge = 'Vrij aantal';
    let statusCls = '';
    if (taak.exactDocenten) {
        constraintBadge = `${assignedDocenten.length} / exact ${taak.exactDocenten}`;
        statusCls = assignedDocenten.length === taak.exactDocenten ? 'ok' : 'warn';
    } else if (taak.maxDocenten) {
        constraintBadge = `${assignedDocenten.length} / max ${taak.maxDocenten}`;
        statusCls = assignedDocenten.length > taak.maxDocenten ? 'warn' : (assignedDocenten.length > 0 ? 'ok' : '');
    } else if (assignedDocenten.length > 0) {
        constraintBadge = `${assignedDocenten.length} gekoppeld`;
        statusCls = 'ok';
    }

    const assignedPillsHtml = assignedDocenten.length > 0
        ? assignedDocenten.map(d => `
            <span class="qa-assigned-tag">
                ${escapeHtml(d.naam)}
                <button type="button" onclick="qaPickDocent('${d.id}')" title="Verwijderen">×</button>
            </span>
        `).join('')
        : '<span class="qa-empty-inline">Nog niemand gekoppeld</span>';

    popover.innerHTML = `
        <div class="qa-header" style="border-left: 4px solid ${taak.kleur || '#6366f1'}">
            <div class="qa-header-info">
                <div class="qa-title">
                    <span>${escapeHtml(taak.naam)}</span>
                    <span class="qa-badge-split ${statusCls}">${constraintBadge}</span>
                </div>
                <div class="qa-subtitle">
                    ⏱️ ${totaalUren.toFixed(1)}u totaal${taak.naarRato ? ' (naar rato)' : ''} • P1:${(taak.urenPerPeriode?.[1] || 0).toFixed(1)} P2:${(taak.urenPerPeriode?.[2] || 0).toFixed(1)} P3:${(taak.urenPerPeriode?.[3] || 0).toFixed(1)} P4:${(taak.urenPerPeriode?.[4] || 0).toFixed(1)}
                </div>
            </div>
            <button type="button" class="qa-close" onclick="closeQuickAssignPopover()" title="Sluiten (Esc)">×</button>
        </div>

        <div class="qa-task-assigned-bar">
            ${assignedPillsHtml}
        </div>

        <div class="qa-picker-section">
            <div class="qa-picker-hint">Klik teamleden aan/uit (saldo = resterende taakuren):</div>
            <input type="text" id="qa-search-input" class="qa-search-input"
                   placeholder="🔎 Typ afkorting + Enter om aan/uit te zetten..."
                   value="${escapeHtml(quickAssignState.searchQuery)}"
                   autocomplete="off"
                   oninput="qaHandleSearchInput(this.value)"
                   onkeydown="qaHandleSearchKeydown(event)">
            <div id="qa-docent-list" class="qa-docent-list">
                ${renderQuickAssignDocentChipsHtml()}
            </div>
        </div>

        <div class="qa-footer">
            <button type="button" class="qa-btn-clear" onclick="qaClearTask()" ${assignedDocenten.length === 0 ? 'disabled' : ''}>
                🗑️ Wis taak
            </button>
            <button type="button" class="qa-btn-done" onclick="closeQuickAssignPopover()">✓ Klaar</button>
        </div>
    `;
}

// ---- POPOVER INTERACTION HANDLERS ----

function qaHandleSearchInput(val) {
    quickAssignState.searchQuery = val;
    quickAssignState.highlightedIndex = 0;
    const listEl = document.getElementById('qa-docent-list');
    if (listEl) {
        listEl.innerHTML = renderQuickAssignDocentChipsHtml();
    }
    const strip = document.getElementById('qa-impact-strip');
    if (strip && quickAssignState.type === 'lesson') {
        strip.innerHTML = renderQaImpactStripHtml();
    }
}
window.qaHandleSearchInput = qaHandleSearchInput;

function qaHandleSearchKeydown(event) {
    const filtered = getFilteredQuickAssignDocenten();
    if (event.key === 'Escape') {
        event.preventDefault();
        closeQuickAssignPopover();
        return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (filtered.length > 0) {
            const step = event.key === 'ArrowDown' ? 1 : -1;
            quickAssignState.highlightedIndex = (quickAssignState.highlightedIndex + step + filtered.length) % filtered.length;
            const listEl = document.getElementById('qa-docent-list');
            if (listEl) {
                const chips = listEl.querySelectorAll('.qa-docent-chip');
                chips.forEach((chip, i) => {
                    const isHit = i === quickAssignState.highlightedIndex;
                    chip.classList.toggle('highlighted', isHit);
                    if (isHit) chip.scrollIntoView({ block: 'nearest' });
                });
            }
            const strip = document.getElementById('qa-impact-strip');
            if (strip && quickAssignState.type === 'lesson') {
                strip.innerHTML = renderQaImpactStripHtml(filtered[quickAssignState.highlightedIndex]?.id);
            }
        }
        return;
    }
    if (event.key === 'Enter') {
        event.preventDefault();
        const target = filtered[quickAssignState.highlightedIndex] || filtered[0];
        if (target) {
            qaPickDocent(target.id);
        }
    }
}
window.qaHandleSearchKeydown = qaHandleSearchKeydown;

function qaSetSingleMode() {
    const vak = state.vakken.find(v => v.id === quickAssignState.vakId);
    const total = getVakUnitCount(vak, quickAssignState.periodeKey);
    quickAssignState.mode = 'single';
    const firstAssigned = quickAssignState.slots.find(s => s.docentId)?.docentId || null;
    quickAssignState.slots = [{ docentId: firstAssigned, count: total }];
    quickAssignState.activeSlotIndex = 0;
    renderQuickAssignPopover(false);
}
window.qaSetSingleMode = qaSetSingleMode;

function qaApplySplitPreset(counts) {
    const prevDocents = quickAssignState.slots.map(s => s.docentId).filter(Boolean);
    quickAssignState.mode = 'split';
    quickAssignState.slots = counts.map((cnt, idx) => ({
        docentId: prevDocents[idx] || null,
        count: cnt
    }));
    // Focus first unassigned slot (or slot 0 if all already assigned)
    const firstEmpty = quickAssignState.slots.findIndex(s => !s.docentId);
    quickAssignState.activeSlotIndex = firstEmpty >= 0 ? firstEmpty : 0;
    quickAssignState.searchQuery = '';
    qaCommitSplitSlots();
    renderQuickAssignPopover(false);
}
window.qaApplySplitPreset = qaApplySplitPreset;

function qaStartCustomSplit() {
    const vak = state.vakken.find(v => v.id === quickAssignState.vakId);
    const total = getVakUnitCount(vak, quickAssignState.periodeKey);
    if (quickAssignState.mode !== 'split') {
        const half1 = Math.ceil(total / 2);
        const half2 = Math.max(1, total - half1);
        qaApplySplitPreset([half1, half2]);
        return;
    }
    // Already in split mode: add another slot by borrowing 1 from largest slot if full
    const used = quickAssignState.slots.reduce((s, x) => s + x.count, 0);
    if (used < total) {
        qaAddSlotForRemaining();
    } else {
        // Find largest slot > 1 and take 1 unit
        let maxIdx = -1;
        let maxVal = 1;
        quickAssignState.slots.forEach((s, i) => {
            if (s.count > maxVal) {
                maxVal = s.count;
                maxIdx = i;
            }
        });
        if (maxIdx >= 0) {
            quickAssignState.slots[maxIdx].count -= 1;
            quickAssignState.slots.push({ docentId: null, count: 1 });
            quickAssignState.activeSlotIndex = quickAssignState.slots.length - 1;
            qaCommitSplitSlots();
            renderQuickAssignPopover(false);
        }
    }
}
window.qaStartCustomSplit = qaStartCustomSplit;

function qaSelectSlot(idx) {
    quickAssignState.activeSlotIndex = idx;
    quickAssignState.searchQuery = '';
    renderQuickAssignPopover(false);
}
window.qaSelectSlot = qaSelectSlot;

function qaAdjustSlotCount(idx, delta) {
    const vak = state.vakken.find(v => v.id === quickAssignState.vakId);
    const total = getVakUnitCount(vak, quickAssignState.periodeKey);
    const slot = quickAssignState.slots[idx];
    if (!slot) return;

    if (delta < 0) {
        if (slot.count <= 1) return;
        slot.count -= 1;
    } else {
        const used = quickAssignState.slots.reduce((s, x) => s + x.count, 0);
        if (used < total) {
            slot.count += 1;
        } else {
            // Smart rebalance: borrow 1 from another slot with count > 1
            let donorIdx = -1;
            for (let i = quickAssignState.slots.length - 1; i >= 0; i--) {
                if (i !== idx && quickAssignState.slots[i].count > 1) {
                    donorIdx = i;
                    break;
                }
            }
            if (donorIdx >= 0) {
                quickAssignState.slots[donorIdx].count -= 1;
                slot.count += 1;
            } else {
                return;
            }
        }
    }
    qaCommitSplitSlots();
    renderQuickAssignPopover(false);
}
window.qaAdjustSlotCount = qaAdjustSlotCount;

function qaRemoveSlot(idx) {
    if (quickAssignState.slots.length <= 1) return;
    quickAssignState.slots.splice(idx, 1);
    if (quickAssignState.activeSlotIndex >= quickAssignState.slots.length) {
        quickAssignState.activeSlotIndex = quickAssignState.slots.length - 1;
    }
    qaCommitSplitSlots();
    renderQuickAssignPopover(false);
}
window.qaRemoveSlot = qaRemoveSlot;

function qaAddSlotForRemaining() {
    const vak = state.vakken.find(v => v.id === quickAssignState.vakId);
    const total = getVakUnitCount(vak, quickAssignState.periodeKey);
    const used = quickAssignState.slots.reduce((s, x) => s + x.count, 0);
    const rem = total - used;
    if (rem <= 0) return;
    quickAssignState.slots.push({ docentId: null, count: rem });
    quickAssignState.activeSlotIndex = quickAssignState.slots.length - 1;
    renderQuickAssignPopover(false);
}
window.qaAddSlotForRemaining = qaAddSlotForRemaining;

function qaCommitSplitSlots() {
    const valid = quickAssignState.slots.filter(s => s.docentId && s.count > 0);
    const { vakId, klas, periodeKey } = quickAssignState;
    const vak = getStateIndex().vakById.get(vakId);
    pushUndoSnapshot(`Splitsing ${vak?.naam || ''} (${klas} ${periodeKey})`);
    applyLessonDistribution(vakId, klas, periodeKey, valid);
    refreshAfterQuickAssign([{ vakId, klas, periodeKey }]);
}

function qaToggleApplyEmptyPeriods(checked) {
    quickAssignState.applyToEmptyPeriods = !!checked;
    const strip = document.getElementById('qa-impact-strip');
    if (strip && quickAssignState.type === 'lesson') {
        strip.innerHTML = renderQaImpactStripHtml();
    }
}
window.qaToggleApplyEmptyPeriods = qaToggleApplyEmptyPeriods;

function qaCopyToOtherPeriods() {
    const { vakId, klas, periodeKey } = quickAssignState;
    const vak = state.vakken.find(v => v.id === vakId);
    if (!vak || !periodeKey.startsWith('P')) return;

    // Check if any other period already has assignments
    const otherPeriods = [1, 2, 3, 4].filter(p => `P${p}` !== periodeKey && (vak.periodes?.[p] || 0) > 0);
    const filledOthers = otherPeriods.filter(p => getLessonAssignments(vakId, klas, `P${p}`).assignedCount > 0);

    let overwrite = false;
    if (filledOthers.length > 0 && filledOthers.length === otherPeriods.length) {
        if (!confirm(`Alle andere periodes van ${vak.naam} (${klas}) zijn al ingevuld. Wil je ze overschrijven met deze verdeling?`)) {
            return;
        }
        overwrite = true;
    } else if (filledOthers.length > 0) {
        overwrite = confirm(`Sommige andere periodes (${filledOthers.map(p => 'P' + p).join(', ')}) zijn al ingevuld.\n\nOK = alles overschrijven\nAnnuleren = alleen lege periodes invullen`);
    }

    const preSnap = captureUndoSnapshot();
    const copied = copyLessonDistributionAcrossPeriods(vakId, klas, periodeKey, overwrite);
    const changed = (copied || []).map(pKey => ({ vakId, klas, periodeKey: pKey }));
    if (copied.length > 0) {
        pushUndoSnapshot(`Kopieer ${vak.naam} (${klas}) → ${copied.join(', ')}`, preSnap);
    }
    refreshAfterQuickAssign(changed);
    if (copied.length > 0) {
        showToast(`✓ Verdeling gekopieerd naar ${copied.join(', ')}`, { undoable: true });
    } else {
        showToast('Geen andere periodes om te kopiëren');
    }
}
window.qaCopyToOtherPeriods = qaCopyToOtherPeriods;

function qaPickDocent(docentId) {
    if (quickAssignState.type === 'task') {
        const taak = state.taken.find(t => t.id === quickAssignState.taakId);
        if (!taak || taak.voorIedereen) return;
        pushUndoSnapshot(`Taak ${taak.naam}`);
        const idx = state.docentTaken.findIndex(dt => dt.docentId === docentId && dt.taakId === taak.id);
        if (idx >= 0) {
            state.docentTaken.splice(idx, 1);
        } else {
            state.docentTaken.push({
                docentId,
                taakId: taak.id,
                periodes: { ...(taak.urenPerPeriode || { 1: 0, 2: 0, 3: 0, 4: 0 }) }
            });
            recordRecentDocent(docentId);
        }
        quickAssignState.searchQuery = '';
        refreshAfterQuickAssign();
        renderQuickAssignPopover(false);
        return;
    }

    // Lesson assignment
    const { vakId, klas, periodeKey, mode, slots, activeSlotIndex, applyToEmptyPeriods } = quickAssignState;
    const vak = state.vakken.find(v => v.id === vakId);
    const total = getVakUnitCount(vak, periodeKey);
    const docent = state.docenten.find(d => d.id === docentId);

    if (mode === 'single') {
        pushUndoSnapshot(`${vak.naam} (${klas} ${periodeKey}) → ${docent?.naam || ''}`);
        applyLessonDistribution(vakId, klas, periodeKey, [{ docentId, count: total }]);
        const changed = [{ vakId, klas, periodeKey }];
        let extraMsg = '';
        if (applyToEmptyPeriods && periodeKey.startsWith('P')) {
            const copied = copyLessonDistributionAcrossPeriods(vakId, klas, periodeKey, false);
            if (copied.length > 0) {
                extraMsg = ` (+ ${copied.join(', ')})`;
                copied.forEach(pKey => changed.push({ vakId, klas, periodeKey: pKey }));
            }
        }
        refreshAfterQuickAssign(changed);
        closeQuickAssignPopover();
        showToast(`✓ ${vak.naam} (${klas} ${periodeKey}) → ${docent?.naam || ''}${extraMsg}`, { undoable: true });
        return;
    }

    // Split mode: assign to active slot (merge if docent already in another slot)
    const duplicateIdx = slots.findIndex((s, i) => i !== activeSlotIndex && s.docentId === docentId);
    if (duplicateIdx >= 0) {
        slots[duplicateIdx].count += slots[activeSlotIndex].count;
        slots.splice(activeSlotIndex, 1);
    } else {
        slots[activeSlotIndex].docentId = docentId;
    }

    qaCommitSplitSlots();
    quickAssignState.searchQuery = '';
    quickAssignState.highlightedIndex = 0;

    // Auto-advance to next empty slot!
    const nextEmpty = slots.findIndex(s => !s.docentId);
    if (nextEmpty >= 0) {
        quickAssignState.activeSlotIndex = nextEmpty;
        renderQuickAssignPopover(false);
    } else {
        // All slots assigned!
        if (applyToEmptyPeriods && periodeKey.startsWith('P')) {
            const copied = copyLessonDistributionAcrossPeriods(vakId, klas, periodeKey, false);
            if (copied.length > 0) {
                refreshAfterQuickAssign(copied.map(pKey => ({ vakId, klas, periodeKey: pKey })));
                showToast(`✓ Splitsing ook gekopieerd naar ${copied.join(', ')}`);
            }
        }
        renderQuickAssignPopover(false);
    }
}
window.qaPickDocent = qaPickDocent;

function qaClearLesson() {
    const { vakId, klas, periodeKey } = quickAssignState;
    const vak = getStateIndex().vakById.get(vakId);
    pushUndoSnapshot(`Wis ${vak?.naam || 'les'} (${klas} ${periodeKey})`);
    applyLessonDistribution(vakId, klas, periodeKey, []);
    refreshAfterQuickAssign([{ vakId, klas, periodeKey }]);
    closeQuickAssignPopover();
    showToast('Les vrijgegeven', { undoable: true });
}
window.qaClearLesson = qaClearLesson;

function qaClearTask() {
    const taakId = quickAssignState.taakId;
    const taak = state.taken.find(t => t.id === taakId);
    pushUndoSnapshot(`Wis taak ${taak?.naam || ''}`);
    state.docentTaken = state.docentTaken.filter(dt => dt.taakId !== taakId);
    refreshAfterQuickAssign();
    renderQuickAssignPopover(false);
    showToast('Taak vrijgegeven', { undoable: true });
}
window.qaClearTask = qaClearTask;

function initQuickAssignGlobalListeners() {
    // Close popover when clicking outside (allow interacting with Urenbonnetje without dismissing popover)
    document.addEventListener('click', (e) => {
        if (!quickAssignState.isOpen) return;
        const popover = document.getElementById('quick-assign-popover');
        const bonnetje = document.getElementById('urenbonnetje-widget');
        if (bonnetje && bonnetje.contains(e.target)) return;
        if (popover && !popover.contains(e.target)) {
            closeQuickAssignPopover();
        }
    });

    // Click-and-drag brush painting ("vegen") — mousemove is only attached while actively dragging
    document.addEventListener('mousedown', startBrushDrag);
    document.addEventListener('mouseup', finishBrushDrag);
    window.addEventListener('blur', finishBrushDrag);

    // Global keyboard shortcuts: Escape & Ctrl+Z (Undo)
    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') {
            const tag = (document.activeElement?.tagName || '').toLowerCase();
            if (tag === 'input' || tag === 'textarea' || tag === 'select' || document.activeElement?.isContentEditable) {
                return;
            }
            const activeView = document.querySelector('.view.active')?.id;
            if (activeView === 'view-klassen' || activeView === 'view-dashboard' || activeView === 'view-taken') {
                if (assignmentUndoStack.length > 0) {
                    e.preventDefault();
                    undoLastAssignment();
                }
            }
            return;
        }
        if (e.key === 'Escape') {
            if (brushDragState.active) {
                finishBrushDrag();
            } else if (quickAssignState.isOpen) {
                closeQuickAssignPopover();
            } else if (quickAssignState.brushDocentId) {
                clearBrushMode();
            } else if (urenbonnetjeState.highlightDocent) {
                toggleUrenbonnetjeHighlight();
            }
        }
    });

    // Reposition or close on window resize
    window.addEventListener('resize', () => {
        if (quickAssignState.isOpen && quickAssignState.anchorEl) {
            positionQuickAssignPopover(quickAssignState.anchorEl);
        }
    });
}

// ============================================
// LIVE URENBONNETJE WIDGET (Lessen & Dashboard)
// ============================================

let urenbonnetjeState = {
    docentId: null,
    pinned: false,
    collapsed: false,
    showPerKlas: true,
    highlightDocent: false,
    activePeriodeKey: null
};

function isUrenbonnetjeContextActive() {
    const activeView = document.querySelector('.view.active')?.id;
    if (activeView === 'view-klassen') return true;
    if (activeView === 'view-dashboard' && dashboardState.currentNiveau === 1) return true;
    return false;
}

function autoFocusUrenbonnetje(docentId, periodeKey = null) {
    if (periodeKey) urenbonnetjeState.activePeriodeKey = periodeKey;
    if (!docentId) return;
    if (!urenbonnetjeState.pinned) {
        urenbonnetjeState.docentId = docentId;
    }
}

function openUrenbonnetjeForDocent(docentId, periodeKey = null) {
    if (periodeKey) urenbonnetjeState.activePeriodeKey = periodeKey;
    if (docentId) urenbonnetjeState.docentId = docentId;
    urenbonnetjeState.collapsed = false;
    renderUrenbonnetje();
    updateAllBrushBars();
}
window.openUrenbonnetjeForDocent = openUrenbonnetjeForDocent;

function selectUrenbonnetjeDocent(docentId) {
    urenbonnetjeState.docentId = docentId || null;
    renderUrenbonnetje();
}
window.selectUrenbonnetjeDocent = selectUrenbonnetjeDocent;

function toggleUrenbonnetjeCollapsed() {
    urenbonnetjeState.collapsed = !urenbonnetjeState.collapsed;
    renderUrenbonnetje();
    updateAllBrushBars();
}
window.toggleUrenbonnetjeCollapsed = toggleUrenbonnetjeCollapsed;

function toggleUrenbonnetjePin() {
    urenbonnetjeState.pinned = !urenbonnetjeState.pinned;
    renderUrenbonnetje();
}
window.toggleUrenbonnetjePin = toggleUrenbonnetjePin;

function toggleUrenbonnetjePerKlas() {
    urenbonnetjeState.showPerKlas = !urenbonnetjeState.showPerKlas;
    renderUrenbonnetje();
}
window.toggleUrenbonnetjePerKlas = toggleUrenbonnetjePerKlas;

function toggleUrenbonnetjeHighlight() {
    urenbonnetjeState.highlightDocent = !urenbonnetjeState.highlightDocent;
    applyDocentHighlightToDOM();
    renderUrenbonnetje();
}
window.toggleUrenbonnetjeHighlight = toggleUrenbonnetjeHighlight;

function applyDocentHighlightToDOM() {
    const shouldHighlight = urenbonnetjeState.highlightDocent && !!urenbonnetjeState.docentId && isUrenbonnetjeContextActive();
    document.body.classList.toggle('docent-highlight-active', shouldHighlight);
    const activeView = document.querySelector('.view.active');
    if (!activeView) return;

    const targetId = urenbonnetjeState.docentId;
    const units = activeView.querySelectorAll('.klas-unit-box, .lessen-eenheid');
    if (!shouldHighlight) {
        units.forEach(el => el.classList.remove('docent-highlight-match'));
        return;
    }
    units.forEach(el => {
        el.classList.toggle('docent-highlight-match', el.dataset.docentId === targetId);
    });
}

function renderUrenbonnetje() {
    const widget = document.getElementById('urenbonnetje-widget');
    if (!widget) return;

    if (!isUrenbonnetjeContextActive() || state.docenten.length === 0) {
        widget.style.display = 'none';
        document.body.classList.remove('docent-highlight-active');
        return;
    }

    const idx = getStateIndex();
    const sorted = sortDocenten(state.docenten);

    // Ensure valid docentId
    if (!urenbonnetjeState.docentId || !idx.docentById.has(urenbonnetjeState.docentId)) {
        urenbonnetjeState.docentId =
            (quickAssignState.brushDocentId && idx.docentById.has(quickAssignState.brushDocentId) ? quickAssignState.brushDocentId : null)
            || (quickAssignState.recentDocentIds.find(id => idx.docentById.has(id)))
            || sorted[0]?.id
            || null;
    }

    const docent = urenbonnetjeState.docentId ? idx.docentById.get(urenbonnetjeState.docentId) : null;
    const stats = docent ? idx.docentStatsById.get(docent.id) : null;
    if (!docent || !stats) {
        widget.style.display = 'none';
        return;
    }

    widget.style.display = 'block';
    const b = stats.basisKlokuren;
    const ow = stats.owKlokuren;
    const gemWk = (b[1] + b[2] + b[3] + b[4]) / 4;
    const saldo = stats.onderwijsVerschil;
    const saldoSign = saldo >= 0 ? '+' : '';
    const saldoCls = saldo >= 0 ? 'pos' : 'neg';
    const fillPct = stats.onderwijsBeschikbaar > 0
        ? Math.min(130, Math.round((stats.onderwijsGeselecteerd / stats.onderwijsBeschikbaar) * 100))
        : 0;
    const barCls = fillPct > 102 ? 'over' : (fillPct >= 90 ? 'near' : 'ok');

    // Collapsed mode: sleek 1-line floating summary pill in bottom-right
    if (urenbonnetjeState.collapsed) {
        widget.className = 'urenbonnetje-widget is-collapsed';
        widget.innerHTML = `
            <button type="button" class="ub-pill-btn" onclick="toggleUrenbonnetjeCollapsed()" title="Klik om het volledige Urenbonnetje uit te klappen">
                <span class="ub-pill-icon">🧾</span>
                <strong class="ub-pill-name">${escapeHtml(docent.naam)}</strong>
                <span class="ub-pill-periods">P1:<b>${b[1].toFixed(1)}</b> P2:<b>${b[2].toFixed(1)}</b> P3:<b>${b[3].toFixed(1)}</b> P4:<b>${b[4].toFixed(1)}</b>u/wk</span>
                <span class="ub-pill-saldo ${saldoCls}">${saldoSign}${saldo.toFixed(0)}u</span>
                <span class="ub-pill-expand">▴</span>
            </button>
        `;
        applyDocentHighlightToDOM();
        return;
    }

    widget.className = 'urenbonnetje-widget is-expanded';

    const docentOptions = sorted.map(d => {
        const s = idx.docentStatsById.get(d.id);
        const diff = s ? s.onderwijsVerschil : 0;
        const sg = diff >= 0 ? '+' : '';
        return `<option value="${d.id}" ${d.id === docent.id ? 'selected' : ''}>${escapeHtml(d.naam)} (${sg}${diff.toFixed(0)}u)</option>`;
    }).join('');

    const activePKey = urenbonnetjeState.activePeriodeKey || '';
    const periodCards = [1, 2, 3, 4].map(p => {
        const ow1 = (p - 1) * 2 + 1;
        const ow2 = (p - 1) * 2 + 2;
        const val = b[p] || 0;
        const isActiveP = activePKey === `P${p}` || activePKey === `OW${ow1}` || activePKey === `OW${ow2}`;
        // Subtle warning tint if weekly load exceeds ~20u * nettoFTE
        const highLoad = stats.nettoFTE > 0 && val > (20 * stats.nettoFTE + 0.01);
        const ow1Val = ow[ow1] || 0;
        const ow2Val = ow[ow2] || 0;
        return `
            <div class="ub-period-cell ${isActiveP ? 'is-active' : ''} ${highLoad ? 'is-high' : ''}">
                <div class="ub-period-lbl">P${p}</div>
                <div class="ub-period-val">${val.toFixed(1)}<small>u</small></div>
                <div class="ub-period-ow">
                    <span class="${activePKey === `OW${ow1}` ? 'ow-active' : ''}">OW${ow1}:${ow1Val.toFixed(1)}</span>
                    <span class="${activePKey === `OW${ow2}` ? 'ow-active' : ''}">OW${ow2}:${ow2Val.toFixed(1)}</span>
                </div>
            </div>
        `;
    }).join('');

    // Per-klas receipt rows
    const klasNames = Object.keys(stats.perKlas || {}).sort((a, bName) => a.localeCompare(bName, 'nl'));
    const totalOw = [1, 2, 3, 4, 5, 6, 7, 8].reduce((sum, n) => sum + (ow[n] || 0), 0);
    const fmtCell = (v) => v > 0 ? v.toFixed(1) : '<span class="ub-zero">·</span>';

    const klasRowsHtml = klasNames.length > 0
        ? klasNames.map(k => {
            const row = stats.perKlas[k];
            return `
                <div class="ub-klas-row">
                    <span class="ub-klas-name">${escapeHtml(k)}</span>
                    <span>${fmtCell(row.P1)}</span>
                    <span>${fmtCell(row.P2)}</span>
                    <span>${fmtCell(row.P3)}</span>
                    <span>${fmtCell(row.P4)}</span>
                    <span>${fmtCell(row.owTotaal)}</span>
                </div>
            `;
        }).join('')
        : '<div class="ub-klas-empty">Nog geen lessen gekoppeld</div>';

    const isBrushOnThis = quickAssignState.brushDocentId === docent.id;

    widget.innerHTML = `
        <div class="ub-header">
            <div class="ub-header-left">
                <span class="ub-icon">🧾</span>
                <select class="ub-docent-select" onchange="selectUrenbonnetjeDocent(this.value)" title="Kies teamlid voor het urenbonnetje">
                    ${docentOptions}
                </select>
                <span class="ub-fte-badge" title="Netto FTE (${stats.brutoFTE.toFixed(2)} bruto − ${stats.inhouding.toFixed(2)} inhouding)">${stats.nettoFTE.toFixed(2)} FTE</span>
            </div>
            <div class="ub-header-actions">
                <button type="button" class="ub-icon-btn ${urenbonnetjeState.pinned ? 'active' : ''}" onclick="toggleUrenbonnetjePin()" title="${urenbonnetjeState.pinned ? 'Vastgezet (klik om weer automatisch mee te laten bewegen)' : 'Vastzetten op dit teamlid'}">📌</button>
                <button type="button" class="ub-icon-btn ${urenbonnetjeState.highlightDocent ? 'active' : ''}" onclick="toggleUrenbonnetjeHighlight()" title="Markeer alle lessen van ${escapeHtml(docent.naam)} op dit scherm">🔍</button>
                <button type="button" class="ub-icon-btn" onclick="toggleUrenbonnetjeCollapsed()" title="Inklappen tot compacte balk">−</button>
            </div>
        </div>

        <div class="ub-saldo-section">
            <div class="ub-saldo-top">
                <span class="ub-saldo-lbl">Onderwijs (75%): <strong>${stats.onderwijsGeselecteerd.toFixed(0)}u</strong> / ${stats.onderwijsBeschikbaar.toFixed(0)}u</span>
                <span class="ub-saldo-val ${saldoCls}">${saldoSign}${saldo.toFixed(0)}u ${saldo >= 0 ? 'over' : 'tekort'}</span>
            </div>
            <div class="ub-progress-track">
                <div class="ub-progress-fill ${barCls}" style="width: ${Math.min(100, fillPct)}%"></div>
            </div>
        </div>

        <div class="ub-week-section">
            <div class="ub-section-title">
                <span>🕐 Lesuren per week <small>(klokuren)</small></span>
                <span class="ub-gem-badge">Gem. ${gemWk.toFixed(1)}u/wk</span>
            </div>
            <div class="ub-periods-grid">
                ${periodCards}
            </div>
        </div>

        <div class="ub-klas-section">
            <button type="button" class="ub-klas-toggle" onclick="toggleUrenbonnetjePerKlas()">
                <span>${urenbonnetjeState.showPerKlas ? '▾' : '▸'} Per klas (${klasNames.length})</span>
                <span class="ub-klas-toggle-hint">${urenbonnetjeState.showPerKlas ? 'verberg' : 'toon'}</span>
            </button>
            ${urenbonnetjeState.showPerKlas ? `
                <div class="ub-klas-table">
                    <div class="ub-klas-header">
                        <span>Klas</span><span>P1</span><span>P2</span><span>P3</span><span>P4</span><span>OW</span>
                    </div>
                    <div class="ub-klas-body">
                        ${klasRowsHtml}
                    </div>
                    <div class="ub-klas-total">
                        <span>Totaal</span>
                        <span>${b[1].toFixed(1)}</span>
                        <span>${b[2].toFixed(1)}</span>
                        <span>${b[3].toFixed(1)}</span>
                        <span>${b[4].toFixed(1)}</span>
                        <span>${totalOw.toFixed(1)}</span>
                    </div>
                </div>
            ` : ''}
        </div>

        <div class="ub-footer">
            <button type="button" class="ub-action-btn ${isBrushOnThis ? 'active' : ''}" onclick="setBrushDocent('${docent.id}')">
                🖌️ ${isBrushOnThis ? 'Kwast actief' : 'Gebruik als kwast'}
            </button>
            <button type="button" class="ub-action-btn ${urenbonnetjeState.highlightDocent ? 'active' : ''}" onclick="toggleUrenbonnetjeHighlight()">
                🔍 ${urenbonnetjeState.highlightDocent ? 'Markering aan' : 'Markeer lessen'}
            </button>
        </div>
    `;

    applyDocentHighlightToDOM();
}
window.renderUrenbonnetje = renderUrenbonnetje;

// ============================================
// KLASSEN VIEW (KLAS-GERICHT VERDELEN)
// ============================================

let klassenState = {
    geselecteerdLeerjaar: null,
    geselecteerdeKlas: null,
    geselecteerdVak: 'alle',
    onlyOpen: false
};

function initKlassenView() {
    const leerjaarSelect = document.getElementById('klassen-leerjaar');
    const klasSelect = document.getElementById('klassen-klas');
    const vakSelect = document.getElementById('klassen-vak');
    const onlyOpenCheck = document.getElementById('klassen-only-open');

    leerjaarSelect?.addEventListener('change', () => {
        klassenState.geselecteerdLeerjaar = leerjaarSelect.value || null;
        klassenState.geselecteerdeKlas = 'alle';
        klassenState.geselecteerdVak = 'alle';
        updateKlassenKlasSelector();
        updateKlassenVakSelector();
        renderKlassenCurriculum();
    });

    klasSelect?.addEventListener('change', () => {
        klassenState.geselecteerdeKlas = klasSelect.value || 'alle';
        renderKlassenCurriculum();
    });

    vakSelect?.addEventListener('change', () => {
        klassenState.geselecteerdVak = vakSelect.value || 'alle';
        renderKlassenCurriculum();
    });

    onlyOpenCheck?.addEventListener('change', () => {
        klassenState.onlyOpen = !!onlyOpenCheck.checked;
        renderKlassenCurriculum();
    });
}

function renderKlassenView() {
    updateKlassenLeerjaarSelector();
    updateKlassenKlasSelector();
    updateKlassenVakSelector();
    updateAllBrushBars();
    renderKlassenCurriculum();
}

function updateKlassenLeerjaarSelector() {
    const selector = document.getElementById('klassen-leerjaar');
    if (!selector) return;

    const sortedLeerjaren = [...state.leerjaren].sort((a, b) => a.naam.localeCompare(b.naam, 'nl'));

    // Auto-select first leerjaar if none selected (or previous selection no longer exists)
    if (sortedLeerjaren.length > 0 && (!klassenState.geselecteerdLeerjaar || !sortedLeerjaren.some(l => l.naam === klassenState.geselecteerdLeerjaar))) {
        klassenState.geselecteerdLeerjaar = sortedLeerjaren[0].naam;
        klassenState.geselecteerdeKlas = 'alle';
    }

    selector.innerHTML = '<option value="">-- Selecteer leerjaar --</option>' +
        sortedLeerjaren.map(lj => `<option value="${escapeHtml(lj.naam)}" ${klassenState.geselecteerdLeerjaar === lj.naam ? 'selected' : ''}>${escapeHtml(lj.naam)}</option>`).join('');
}

function updateKlassenKlasSelector() {
    const selector = document.getElementById('klassen-klas');
    if (!selector) return;

    if (!klassenState.geselecteerdLeerjaar) {
        selector.innerHTML = '<option value="">-- Selecteer eerst leerjaar --</option>';
        selector.disabled = true;
        return;
    }

    const leerjaar = state.leerjaren.find(l => l.naam === klassenState.geselecteerdLeerjaar);
    if (!leerjaar) {
        selector.innerHTML = '<option value="">-- Geen klassen --</option>';
        selector.disabled = true;
        return;
    }

    selector.disabled = false;
    const leerjaarVakken = state.vakken.filter(v => v.leerjaar === leerjaar.naam);

    if (!klassenState.geselecteerdeKlas || (klassenState.geselecteerdeKlas !== 'alle' && !leerjaar.klassen.includes(klassenState.geselecteerdeKlas))) {
        klassenState.geselecteerdeKlas = 'alle';
    }
    const currentValue = klassenState.geselecteerdeKlas;

    const classOptions = (leerjaar.klassen || []).map(k => {
        const stats = calculateKlasProgressUnfiltered(k, leerjaarVakken);
        const pct = stats.total > 0 ? Math.round((stats.selected / stats.total) * 100) : 0;
        return `<option value="${escapeHtml(k)}" ${currentValue === k ? 'selected' : ''}>${escapeHtml(k)} (${pct}%)</option>`;
    }).join('');

    selector.innerHTML = `<option value="alle"${currentValue === 'alle' ? ' selected' : ''}>Alle klassen (${(leerjaar.klassen || []).length})</option>` + classOptions;
}

function calculateKlasProgressUnfiltered(klas, vakken) {
    const toewMap = getStateIndex().toewijzingByBlokjeId;
    let total = 0;
    let selected = 0;
    (vakken || []).forEach(vak => {
        if (vak.klassen && !vak.klassen.includes(klas)) return;
        for (let p = 1; p <= 4; p++) {
            const c = vak.periodes?.[p] || 0;
            for (let i = 1; i <= c; i++) {
                total++;
                if (toewMap.has(`${vak.id}-${klas}-P${p}-${i}`)) selected++;
            }
            const ow1 = (p - 1) * 2 + 1;
            const ow2 = (p - 1) * 2 + 2;
            const oc1 = vak.ontwikkelweken?.[ow1] || 0;
            for (let i = 1; i <= oc1; i++) {
                total++;
                if (toewMap.has(`${vak.id}-${klas}-OW${ow1}-${i}`)) selected++;
            }
            const oc2 = vak.ontwikkelweken?.[ow2] || 0;
            for (let i = 1; i <= oc2; i++) {
                total++;
                if (toewMap.has(`${vak.id}-${klas}-OW${ow2}-${i}`)) selected++;
            }
        }
    });
    return { total, selected };
}

function updateKlassenVakSelector() {
    const selector = document.getElementById('klassen-vak');
    if (!selector) return;

    if (!klassenState.geselecteerdLeerjaar) {
        selector.innerHTML = '<option value="alle">Alle vakken</option>';
        selector.disabled = true;
        return;
    }

    const leerjaarVakken = state.vakken
        .filter(v => v.leerjaar === klassenState.geselecteerdLeerjaar)
        .map(v => v.naam);

    const uniqueVakken = [...new Set(leerjaarVakken)].sort((a, b) => a.localeCompare(b, 'nl'));

    const currentValue = klassenState.geselecteerdVak || 'alle';
    selector.disabled = false;
    selector.innerHTML = '<option value="alle"' + (currentValue === 'alle' ? ' selected' : '') + '>Alle vakken</option>' +
        uniqueVakken.map(v => `<option value="${escapeHtml(v)}" ${currentValue === v ? 'selected' : ''}>${escapeHtml(v)}</option>`).join('');
}

function renderKlassenCurriculum() {
    const container = document.getElementById('klassen-curriculum-grid');
    const titel = document.getElementById('klassen-klas-titel');
    const leerjaarTitel = document.getElementById('klassen-leerjaar-titel');
    if (!container) return;

    // Keep class dropdown percentages fresh
    updateKlassenKlasSelector();

    if (!klassenState.geselecteerdLeerjaar) {
        container.innerHTML = '<p class="empty-state">Selecteer een leerjaar om lessen per klas te verdelen</p>';
        if (titel) titel.textContent = '';
        if (leerjaarTitel) leerjaarTitel.textContent = '';
        return;
    }

    const leerjaar = state.leerjaren.find(l => l.naam === klassenState.geselecteerdLeerjaar);
    if (!leerjaar) {
        container.innerHTML = '<p class="empty-state">Leerjaar niet gevonden</p>';
        return;
    }

    const klassenToShow = (!klassenState.geselecteerdeKlas || klassenState.geselecteerdeKlas === 'alle')
        ? (leerjaar.klassen || [])
        : [klassenState.geselecteerdeKlas];

    let alleVakken = state.vakken.filter(v => v.leerjaar === klassenState.geselecteerdLeerjaar);
    if (klassenState.geselecteerdVak && klassenState.geselecteerdVak !== 'alle') {
        alleVakken = alleVakken.filter(v => v.naam === klassenState.geselecteerdVak);
    }

    const basisVakken = alleVakken.filter(v => v.type !== 'ontwikkelweken' && v.periodes);
    const owVakken = alleVakken.filter(v => v.type === 'ontwikkelweken' && v.ontwikkelweken);

    // Year & class progress
    const yearStats = calculateUnfilteredLeerjaarProgress(leerjaar.naam, leerjaar.klassen || [], alleVakken);
    const yearPct = yearStats.total > 0 ? Math.round((yearStats.selected / yearStats.total) * 100) : 0;

    let classTotal = 0;
    let classSelected = 0;
    klassenToShow.forEach(k => {
        const s = calculateKlasProgressUnfiltered(k, alleVakken);
        classTotal += s.total;
        classSelected += s.selected;
    });
    const classPct = classTotal > 0 ? Math.round((classSelected / classTotal) * 100) : 0;
    const classOpen = Math.max(0, classTotal - classSelected);

    if (leerjaarTitel) {
        leerjaarTitel.innerHTML = `<span style="color:var(--accent-primary)">${escapeHtml(leerjaar.naam)}</span> <span class="klas-pct-badge">${yearPct}% verdeeld</span>`;
    }
    if (titel) {
        const klasLabel = (!klassenState.geselecteerdeKlas || klassenState.geselecteerdeKlas === 'alle')
            ? 'Alle klassen'
            : escapeHtml(klassenState.geselecteerdeKlas);
        const openBadge = classOpen > 0
            ? ` <span class="klas-open-summary">${classOpen} eenh. open</span>`
            : ` <span class="klas-done-summary">✓ 100% verdeeld</span>`;
        titel.innerHTML = `<span style="color:var(--text-primary)">• ${klasLabel}</span>${klassenState.geselecteerdeKlas && klassenState.geselecteerdeKlas !== 'alle' ? ` <span class="klas-pct-badge">${classPct}%</span>` : ''}${openBadge}`;
    }

    if (alleVakken.length === 0) {
        container.innerHTML = '<p class="empty-state">Geen lessen voor dit leerjaar</p>';
        return;
    }

    const onlyOpen = !!klassenState.onlyOpen;
    let totalRenderedCards = 0;

    const html = klassenToShow.map(currentKlas => {
        const klasStats = calculateKlasProgressUnfiltered(currentKlas, alleVakken);
        const kPct = klasStats.total > 0 ? Math.round((klasStats.selected / klasStats.total) * 100) : 0;
        const kOpen = Math.max(0, klasStats.total - klasStats.selected);

        if (onlyOpen && kOpen === 0) return '';

        const periodesHtml = [1, 2, 3, 4].map(periode => {
            const ow1 = (periode - 1) * 2 + 1;
            const ow2 = (periode - 1) * 2 + 2;

            const sortByUnits = (keyGetter) => (a, b) => {
                const uA = keyGetter(a);
                const uB = keyGetter(b);
                if (uB !== uA) return uB - uA;
                return (a.naam || '').localeCompare(b.naam || '', 'nl');
            };

            let basisList = basisVakken
                .filter(v => (v.periodes?.[periode] || 0) > 0)
                .sort(sortByUnits(v => v.periodes[periode] || 0));
            let ow1List = owVakken
                .filter(v => (v.ontwikkelweken?.[ow1] || 0) > 0)
                .sort(sortByUnits(v => v.ontwikkelweken[ow1] || 0));
            let ow2List = owVakken
                .filter(v => (v.ontwikkelweken?.[ow2] || 0) > 0)
                .sort(sortByUnits(v => v.ontwikkelweken[ow2] || 0));

            if (onlyOpen) {
                basisList = basisList.filter(v => getLessonAssignments(v.id, currentKlas, `P${periode}`).openCount > 0);
                ow1List = ow1List.filter(v => getLessonAssignments(v.id, currentKlas, `OW${ow1}`).openCount > 0);
                ow2List = ow2List.filter(v => getLessonAssignments(v.id, currentKlas, `OW${ow2}`).openCount > 0);
                if (basisList.length === 0 && ow1List.length === 0 && ow2List.length === 0) {
                    return '';
                }
            }

            totalRenderedCards += basisList.length + ow1List.length + ow2List.length;

            return `
                <div class="periode-row periode-row-3col">
                    <div class="periode-section basisweken-section">
                        <div class="periode-section-header">
                            <h4>📚 Periode ${periode}</h4>
                            <span class="periode-section-count">${state.basisweken[periode] || 8} weken</span>
                        </div>
                        ${basisList.map(v => renderKlasLesCard(v, `P${periode}`, currentKlas)).join('')}
                        ${basisList.length === 0 ? `<p class="empty-state compact-empty">${onlyOpen ? '✓ Alles verdeeld' : 'Geen lessen'}</p>` : ''}
                    </div>
                    <div class="periode-section ow-section">
                        <div class="periode-section-header">
                            <h4>⭐ Ontwikkelweek ${ow1}</h4>
                        </div>
                        ${ow1List.map(v => renderKlasLesCard(v, `OW${ow1}`, currentKlas)).join('')}
                        ${ow1List.length === 0 ? `<p class="empty-state compact-empty">${onlyOpen ? '✓ Alles verdeeld' : 'Geen lessen'}</p>` : ''}
                    </div>
                    <div class="periode-section ow-section">
                        <div class="periode-section-header">
                            <h4>⭐ Ontwikkelweek ${ow2}</h4>
                        </div>
                        ${ow2List.map(v => renderKlasLesCard(v, `OW${ow2}`, currentKlas)).join('')}
                        ${ow2List.length === 0 ? `<p class="empty-state compact-empty">${onlyOpen ? '✓ Alles verdeeld' : 'Geen lessen'}</p>` : ''}
                    </div>
                </div>
            `;
        }).join('');

        if (!periodesHtml) return '';

        const classHeader = klassenToShow.length > 1 ? `
            <div class="klas-section-header" data-klas="${escapeHtml(currentKlas)}">
                <h3>🏫 ${escapeHtml(currentKlas)}</h3>
                <span class="klas-pct-badge">${kPct}%</span>
                ${kOpen > 0 ? `<span class="klas-open-summary">${kOpen} eenh. open</span>` : '<span class="klas-done-summary">✓ compleet</span>'}
            </div>
        ` : '';

        return `<div class="klas-block" data-klas="${escapeHtml(currentKlas)}">${classHeader}${periodesHtml}</div>`;
    }).join('');

    if (!html || totalRenderedCards === 0) {
        container.innerHTML = onlyOpen
            ? '<p class="empty-state">🎉 Alle lessen in deze selectie zijn 100% verdeeld!</p>'
            : '<p class="empty-state">Geen lessen gevonden voor deze selectie.</p>';
        return;
    }

    container.innerHTML = html;
    if (typeof applyDocentHighlightToDOM === 'function') applyDocentHighlightToDOM();
}

function renderKlasLesCard(vak, periodeKey, klas) {
    const info = getLessonAssignments(vak.id, klas, periodeKey);
    const isSplitsbaar = vak.splitsbaar !== false;
    const docentById = getStateIndex().docentById;

    // Summary pills of assigned docents (or open indicator)
    let statusHtml = '';
    if (info.status === 'empty') {
        statusHtml = `<span class="klas-les-badge open">+ Koppel (${info.total}e)</span>`;
    } else if (info.status === 'partial') {
        const names = info.byDocent.map(d => `${escapeHtml(d.docent?.naam || '?')} (${d.count})`).join(', ');
        statusHtml = `<span class="klas-les-assigned-names">${names}</span> <span class="klas-les-badge partial">${info.openCount} open</span>`;
    } else {
        const names = info.byDocent.map(d =>
            info.byDocent.length > 1
                ? `${escapeHtml(d.docent?.naam || '?')} (${d.count})`
                : escapeHtml(d.docent?.naam || '?')
        ).join(' • ');
        statusHtml = `<span class="klas-les-badge complete">✓ ${names}</span>`;
    }

    const unitsHtml = info.units.map(u => {
        const docent = u.docentId ? docentById.get(u.docentId) : null;
        const afk = docent ? (docent.naam || '').substring(0, 3).toLowerCase() : '+';
        const title = docent ? `${docent.naam} (eenheid ${u.num}) — Alt+klik = Urenbonnetje` : `Openstaande eenheid ${u.num} — klik om te koppelen`;
        return `<div class="klas-unit-box ${docent ? 'filled' : 'open'}"
                     style="${docent ? `background: ${vak.kleur}; border-color: ${vak.kleur};` : ''}"
                     data-vak-id="${vak.id}"
                     data-klas="${escapeHtml(klas)}"
                     data-periode="${periodeKey}"
                     data-unit-num="${u.num}"
                     data-docent-id="${u.docentId || ''}"
                     title="${escapeHtml(title)}"
                     onclick="handleUnitQuickClick(event, this)">${escapeHtml(afk)}</div>`;
    }).join('');

    return `
        <div class="klas-les-card status-${info.status}"
             style="border-left-color: ${vak.kleur}"
             data-vak-id="${vak.id}"
             data-klas="${escapeHtml(klas)}"
             data-periode="${periodeKey}"
             onclick="handleLessonQuickClick(event, this)">
            <div class="klas-les-top">
                <div class="klas-les-title-wrap">
                    <span class="klas-les-naam">${escapeHtml(vak.naam)}</span>
                    <span class="klas-les-meta">${isSplitsbaar ? '✂️' : '🔒'} ${info.total}e (${(info.total * 0.5).toFixed(1)}u)</span>
                </div>
                <div class="klas-les-status">${statusHtml}</div>
            </div>
            <div class="klas-les-units">${unitsHtml}</div>
        </div>
    `;
}

// ============================================
// TAKEN VIEW (Taak-gericht toewijzen)
// ============================================

let takenViewState = {
    statusFilter: 'alle'
};

function initTakenView() {
    const searchInput = document.getElementById('taken-search');
    if (searchInput) {
        searchInput.addEventListener('input', () => {
            renderTakenSelectie();
        });
    }

    const statusSelect = document.getElementById('taken-status-filter');
    if (statusSelect) {
        statusSelect.addEventListener('change', () => {
            takenViewState.statusFilter = statusSelect.value || 'alle';
            renderTakenSelectie();
        });
    }
}

function renderTakenSelectie() {
    const container = document.getElementById('taken-selectie-grid');
    if (!container) return;

    if (state.taken.length === 0) {
        container.innerHTML = '<p class="empty-state">Nog geen taken aangemaakt in Takenbeheer</p>';
        return;
    }

    const searchInput = document.getElementById('taken-search');
    const searchQuery = (searchInput?.value || '').toLowerCase().trim();
    const statusFilter = takenViewState.statusFilter || 'alle';

    const filteredTaken = state.taken.filter(taak => {
        if (searchQuery && !(taak.naam || '').toLowerCase().includes(searchQuery)) return false;

        if (statusFilter !== 'alle') {
            const isVoorIedereen = taak.voorIedereen;
            const assignedCount = isVoorIedereen
                ? state.docenten.length
                : state.docentTaken.filter(dt => dt.taakId === taak.id).length;
            const isMaxOver = taak.maxDocenten && assignedCount > taak.maxDocenten;
            const isExactWrong = taak.exactDocenten && assignedCount !== taak.exactDocenten;
            const isProperlyDone = (isVoorIedereen || assignedCount > 0) && !isMaxOver && !isExactWrong;

            if (statusFilter === 'open' && isProperlyDone) return false;
            if (statusFilter === 'verdeeld' && !isProperlyDone) return false;
        }
        return true;
    });

    if (filteredTaken.length === 0) {
        container.innerHTML = '<p class="empty-state">Geen taken gevonden voor deze filter</p>';
        return;
    }

    const sortedTaken = [...filteredTaken].sort((a, b) => a.naam.localeCompare(b.naam, 'nl'));

    container.innerHTML = sortedTaken.map(taak => {
        const urenPerPeriode = taak.urenPerPeriode || { 1: 0, 2: 0, 3: 0, 4: 0 };
        const totaalUren = Object.values(urenPerPeriode).reduce((a, b) => a + b, 0);
        const isVoorIedereen = taak.voorIedereen;
        const kleur = taak.kleur || '#6366f1';

        const alleDocentenDieTaakHebben = isVoorIedereen
            ? sortDocenten(state.docenten).map(d => ({ id: d.id, naam: d.naam }))
            : state.docentTaken
                .filter(dt => dt.taakId === taak.id)
                .map(dt => {
                    const docent = state.docenten.find(d => d.id === dt.docentId);
                    return docent ? { id: docent.id, naam: docent.naam } : null;
                })
                .filter(Boolean);

        const count = alleDocentenDieTaakHebben.length;
        const isMaxOverschreden = !isVoorIedereen && taak.maxDocenten && count > taak.maxDocenten;
        const isExactVerkeerd = !isVoorIedereen && taak.exactDocenten && count !== taak.exactDocenten;
        const isProperlyDone = (isVoorIedereen || count > 0) && !isMaxOverschreden && !isExactVerkeerd;

        const constraints = [];
        if (isVoorIedereen) constraints.push('voor alle teamleden');
        else if (taak.exactDocenten) constraints.push(`exact ${taak.exactDocenten} ${taak.exactDocenten === 1 ? 'teamlid' : 'teamleden'}`);
        else if (taak.maxDocenten) constraints.push(`max ${taak.maxDocenten} ${taak.maxDocenten === 1 ? 'teamlid' : 'teamleden'}`);
        if (taak.naarRato) constraints.push('naar rato');
        const constraintText = constraints.length > 0
            ? ` <span class="max-docenten-info">(${constraints.join('; ')})</span>`
            : '';

        let warningHtml = '';
        if (isMaxOverschreden) {
            const diff = count - taak.maxDocenten;
            warningHtml = `<span class="max-overschreden">⚠️ ${diff} te veel</span>`;
        } else if (isExactVerkeerd) {
            const diff = count - taak.exactDocenten;
            warningHtml = diff > 0
                ? `<span class="max-overschreden">⚠️ ${diff} te veel</span>`
                : `<span class="max-overschreden">⚠️ ${Math.abs(diff)} te weinig</span>`;
        }

        const assignedChipsHtml = isVoorIedereen
            ? `<span class="taak-chip-all">👥 Alle ${state.docenten.length} teamleden</span>`
            : (alleDocentenDieTaakHebben.length > 0
                ? alleDocentenDieTaakHebben.map(d => `<span class="taak-chip-assigned">${escapeHtml(d.naam)}</span>`).join('')
                : '<span class="taak-chip-open">+ Koppel teamlid</span>');

        const itemClass = isVoorIedereen
            ? 'taak-selectie-item voor-iedereen'
            : isProperlyDone
                ? 'taak-selectie-item selected'
                : 'taak-selectie-item needs-attention';

        return `
            <div class="${itemClass}"
                 data-taak-id="${taak.id}"
                 style="border-left-color: ${kleur}"
                 onclick="openTaskQuickAssign('${taak.id}', this, event)">
                <div class="taak-selectie-icon-wrapper">
                    <div class="taak-doc-icon taak-doc-icon-small" style="background: ${kleur}">
                        <div class="taak-doc-fold"></div>
                        <div class="taak-doc-lines">
                            <span></span><span></span><span></span>
                        </div>
                    </div>
                </div>
                <div class="taak-selectie-info">
                    <div class="taak-selectie-header">
                        <span class="taak-selectie-naam">${escapeHtml(taak.naam)}${constraintText}</span>
                        ${warningHtml}
                    </div>
                    <div class="taak-selectie-meta">
                        <span>⏱️ ${totaalUren.toFixed(1)}u totaal</span>
                        <span class="taak-periodes-inline">P1: ${(urenPerPeriode[1] || 0).toFixed(1)} • P2: ${(urenPerPeriode[2] || 0).toFixed(1)} • P3: ${(urenPerPeriode[3] || 0).toFixed(1)} • P4: ${(urenPerPeriode[4] || 0).toFixed(1)}</span>
                    </div>
                    <div class="taak-assigned-chips">
                        ${assignedChipsHtml}
                        ${!isVoorIedereen && alleDocentenDieTaakHebben.length > 0 ? '<span class="taak-chip-add">+ / ✏️</span>' : ''}
                    </div>
                </div>
            </div>
        `;
    }).join('');
}

function initVerdelingView() {
    const selector = document.getElementById('select-docent');
    selector.addEventListener('change', () => {
        state.geselecteerdeDocent = selector.value || null;
        renderVerdelingView();
    });
}

function renderVerdelingView() {
    const container = document.getElementById('mijn-overzicht-grid');

    if (!state.geselecteerdeDocent) {
        container.innerHTML = '<p class="empty-state">Selecteer een teamlid om je overzicht te zien</p>';
        // Also clear the taken grid
        const takenGrid = document.getElementById('taken-grid');
        if (takenGrid) {
            takenGrid.innerHTML = '<p class="empty-state">Selecteer een teamlid om taken te zien</p>';
        }
        // Remove totale inzet bar if it exists
        const existingTotaleInzet = document.querySelector('.totale-inzet-bar');
        if (existingTotaleInzet) {
            existingTotaleInzet.remove();
        }
        return;
    }

    const docent = state.docenten.find(d => d.id === state.geselecteerdeDocent);
    if (!docent) return;

    // Get all toewijzingen for this docent
    const mijnToewijzingen = state.toewijzingen.filter(t => t.docentId === state.geselecteerdeDocent);

    // Group by periode (P1-P4 and OW1-OW8)
    const grouped = {};
    mijnToewijzingen.forEach(t => {
        const pKey = t.periode.toString();
        if (!grouped[pKey]) grouped[pKey] = [];

        // Find blokje details
        const allBlokjes = generateAllBlokjes();
        const blokje = allBlokjes.find(b => b.id === t.blokjeId);
        if (blokje) {
            grouped[pKey].push(blokje);
        }
    });

    // Render in Klassen-style layout: 4 rows, 3 columns each
    container.innerHTML = [1, 2, 3, 4].map(periode => {
        const ow1 = (periode - 1) * 2 + 1;
        const ow2 = (periode - 1) * 2 + 2;

        const basisBlokjes = grouped[`P${periode}`] || grouped[periode] || [];
        const ow1Blokjes = grouped[`OW${ow1}`] || [];
        const ow2Blokjes = grouped[`OW${ow2}`] || [];

        // Correct calculation:
        // 1 eenheid = 0.5 klokuur, dus eenheden / 2 = klokuren
        // Basisweken: eenheden × basisweken / 2
        // OW: eenheden / 2 (ontwikkelweken zijn elk 1 week)
        const basiswekenAantal = state.basisweken[periode] || 8;
        const basisKlokuren = basisBlokjes.length * basiswekenAantal / 2;
        const ow1Klokuren = ow1Blokjes.length / 2;
        const ow2Klokuren = ow2Blokjes.length / 2;
        const periodeKlokuren = basisKlokuren + ow1Klokuren + ow2Klokuren;

        // Calculate klokuren per section (eenheden × 0.5, per week without basisweken multiplier)
        const basisKlokurenPerWeek = basisBlokjes.length * 0.5;
        const ow1KlokurenPerWeek = ow1Blokjes.length * 0.5;
        const ow2KlokurenPerWeek = ow2Blokjes.length * 0.5;

        // Helper function to calculate VZNZ per blokjes array
        function calcVznzForBlokjes(blokjes, multiplier = 1) {
            const vznzPerFactor = {};
            blokjes.forEach(blokje => {
                const vak = state.vakken.find(v => v.id === blokje.vakId);
                const factor = (vak && vak.opslagfactor !== undefined) ? vak.opslagfactor : 40;
                if (!vznzPerFactor[factor]) {
                    vznzPerFactor[factor] = { klokuren: 0 };
                }
                vznzPerFactor[factor].klokuren += 0.5 * multiplier;
            });

            let totaalVznz = 0;
            const rows = Object.keys(vznzPerFactor).sort((a, b) => b - a).map(factor => {
                const vznz = vznzPerFactor[factor].klokuren * (factor / 100);
                totaalVznz += vznz;
                return '<div class="uren-mini-row"><span>VZNZ ' + factor + '%</span><span>' + vznz.toFixed(1) + '</span></div>';
            }).join('');

            return { rows, totaal: totaalVznz };
        }

        // Calculate for each section
        const basisKlokurenTotaal = basisKlokurenPerWeek * basiswekenAantal;
        const basisVznz = calcVznzForBlokjes(basisBlokjes, basiswekenAantal);
        const basisTotaal = basisKlokurenTotaal + basisVznz.totaal;

        const ow1KlokurenTotaal = ow1KlokurenPerWeek; // 1 week
        const ow1Vznz = calcVznzForBlokjes(ow1Blokjes, 1);
        const ow1Totaal = ow1KlokurenTotaal + ow1Vznz.totaal;

        const ow2KlokurenTotaal = ow2KlokurenPerWeek; // 1 week
        const ow2Vznz = calcVznzForBlokjes(ow2Blokjes, 1);
        const ow2Totaal = ow2KlokurenTotaal + ow2Vznz.totaal;

        const periodeTotaal = basisTotaal + ow1Totaal + ow2Totaal;

        return `
            <div class="periode-container">
                <div class="periode-main-header">
                    <h3>📅 Periode ${periode}</h3>
                </div>
                <div class="periode-row">
                    <div class="periode-section basisweken-section">
                        <div class="periode-section-header">
                            <h4>Basisweken</h4>
                            <span class="periode-section-count">${basisKlokurenPerWeek.toFixed(1)} klokuren les p/w</span>
                        </div>
                        ${renderMijnBlokjesPerVak(basisBlokjes, `P${periode}`)}
                        ${basisBlokjes.length === 0 ? '<p class="empty-state" style="font-size:0.75rem">Geen eenheden</p>' : ''}
                    </div>
                    <div class="periode-section ow-section">
                        <div class="periode-section-header">
                            <h4>Ontwikkelweek ${ow1}</h4>
                            <span class="periode-section-count">${ow1KlokurenPerWeek.toFixed(1)} klokuren les deze week</span>
                        </div>
                        ${renderMijnBlokjesPerVak(ow1Blokjes, `OW${ow1}`)}
                        ${ow1Blokjes.length === 0 ? '<p class="empty-state" style="font-size:0.75rem">Geen eenheden</p>' : ''}
                    </div>
                    <div class="periode-section ow-section">
                        <div class="periode-section-header">
                            <h4>Ontwikkelweek ${ow2}</h4>
                            <span class="periode-section-count">${ow2KlokurenPerWeek.toFixed(1)} klokuren les deze week</span>
                        </div>
                        ${renderMijnBlokjesPerVak(ow2Blokjes, `OW${ow2}`)}
                        ${ow2Blokjes.length === 0 ? '<p class="empty-state" style="font-size:0.75rem">Geen eenheden</p>' : ''}
                    </div>
                    <div class="periode-section uren-section">
                        <div class="periode-section-header">
                            <h4>Uren</h4>
                        </div>
                        <div class="uren-drie-kolommen">
                            <div class="uren-kolom">
                                <div class="uren-kolom-header">Basisweken (×${basiswekenAantal})</div>
                                <div class="uren-mini-row"><span>Klokuren</span><span>${basisKlokurenTotaal.toFixed(1)}</span></div>
                                ${basisVznz.rows}
                                <div class="uren-mini-subtotal"><span>Subtotaal</span><span>${basisTotaal.toFixed(1)}</span></div>
                            </div>
                            <div class="uren-kolom">
                                <div class="uren-kolom-header">OW${ow1}</div>
                                <div class="uren-mini-row"><span>Klokuren</span><span>${ow1KlokurenTotaal.toFixed(1)}</span></div>
                                ${ow1Vznz.rows}
                                <div class="uren-mini-subtotal"><span>Subtotaal</span><span>${ow1Totaal.toFixed(1)}</span></div>
                            </div>
                            <div class="uren-kolom">
                                <div class="uren-kolom-header">OW${ow2}</div>
                                <div class="uren-mini-row"><span>Klokuren</span><span>${ow2KlokurenTotaal.toFixed(1)}</span></div>
                                ${ow2Vznz.rows}
                                <div class="uren-mini-subtotal"><span>Subtotaal</span><span>${ow2Totaal.toFixed(1)}</span></div>
                            </div>
                        </div>
                        <div class="uren-table-subtotal">
                            <span>Totaal Onderwijs</span>
                            <span class="uren-totaal">${periodeTotaal.toFixed(1)}</span>
                        </div>
                    </div>
                </div>
            </div>
        `;
    }).join('');

    // Add total row - calculate totaal onderwijs (klokuren + VZNZ) with basisweken
    let totaalKlokuren = 0;
    let totaalVznzSchoolJaar = 0;
    [1, 2, 3, 4].forEach(periode => {
        const ow1 = (periode - 1) * 2 + 1;
        const ow2 = (periode - 1) * 2 + 2;
        const basisBlokjes = grouped[`P${periode}`] || grouped[periode] || [];
        const ow1Blokjes = grouped[`OW${ow1}`] || [];
        const ow2Blokjes = grouped[`OW${ow2}`] || [];
        const basiswekenAantal = state.basisweken[periode] || 8;

        // Basisweken: klokuren × aantal weken
        totaalKlokuren += basisBlokjes.length * 0.5 * basiswekenAantal;
        // OW: 1 week each
        totaalKlokuren += ow1Blokjes.length * 0.5;
        totaalKlokuren += ow2Blokjes.length * 0.5;

        // Calculate VZNZ with correct multipliers
        basisBlokjes.forEach(blokje => {
            const vak = state.vakken.find(v => v.id === blokje.vakId);
            const factor = (vak && vak.opslagfactor !== undefined) ? vak.opslagfactor : 40;
            totaalVznzSchoolJaar += 0.5 * basiswekenAantal * (factor / 100);
        });
        [...ow1Blokjes, ...ow2Blokjes].forEach(blokje => {
            const vak = state.vakken.find(v => v.id === blokje.vakId);
            const factor = (vak && vak.opslagfactor !== undefined) ? vak.opslagfactor : 40;
            totaalVznzSchoolJaar += 0.5 * (factor / 100);
        });
    });

    const totaalOnderwijs = totaalKlokuren + totaalVznzSchoolJaar;

    container.innerHTML += `
        <div class="totaal-row">
            <div class="totaal-label">Totaal Onderwijs</div>
            <div class="totaal-value"><strong class="uren-totaal">${totaalOnderwijs.toFixed(1)}</strong> <small>(incl. ${totaalVznzSchoolJaar.toFixed(1)} VZNZ)</small></div>
        </div>
    `;

    // Render tasks for this docent and get taakuren total
    const { totaalTaakuren } = renderMijnTaken();

    // Add Totaal Taakuren row to the tasks container
    const takenContainer = document.getElementById('taken-grid');
    if (takenContainer && totaalTaakuren > 0) {
        takenContainer.innerHTML += `
            <div class="totaal-row taakuren">
                <div class="totaal-label">Totaal Taakuren</div>
                <div class="totaal-value"><strong class="uren-totaal">${totaalTaakuren.toFixed(1)}</strong></div>
            </div>
        `;
    }

    // Add Totale inzet bar as the last element in the mijn-overzicht-layout
    const totaleInzet = totaalOnderwijs + totaalTaakuren;
    const layoutContainer = document.querySelector('.mijn-overzicht-layout');
    if (layoutContainer) {
        // Remove existing totale-inzet bar if present
        const existingTotaleInzet = layoutContainer.querySelector('.totale-inzet-container');
        if (existingTotaleInzet) {
            existingTotaleInzet.remove();
        }

        // Get docent's available hours
        const BESCHIKBAAR_PER_FTE = 1600; // 1659 - 59 uur deskundigheidsbevordering
        const docent = state.docenten.find(d => d.id === state.geselecteerdeDocent);
        const brutoFTE = docent?.aanstellingBruto ?? 1.0;
        const inhouding = docent?.inhouding ?? 0;
        const nettoFTE = brutoFTE - inhouding;
        const beschikbareUren = nettoFTE * BESCHIKBAAR_PER_FTE;
        const beschikbaarOnderwijs = beschikbareUren * 0.75;
        const beschikbaarTaken = beschikbareUren * 0.25;

        // Calculate differences
        const verschilOnderwijs = beschikbaarOnderwijs - totaalOnderwijs;
        const verschilTaken = beschikbaarTaken - totaalTaakuren;
        const verschilTotaal = beschikbareUren - totaleInzet;

        // Helper for styling
        const formatVerschil = (val) => {
            const sign = val >= 0 ? '+' : '';
            const cls = val >= 0 ? 'positief' : 'negatief';
            return `<span class="balans-verschil ${cls}">${sign}${val.toFixed(1)}</span>`;
        };

        // Add new totale inzet bar with balance
        const totaleInzetContainer = document.createElement('div');
        totaleInzetContainer.className = 'totale-inzet-container';
        totaleInzetContainer.innerHTML = `
            <div class="totale-inzet-row">
                <div class="totale-inzet-label">Totale inzet</div>
                <div class="totale-inzet-value">${totaleInzet.toFixed(1)} uur</div>
            </div>
            <div class="uren-balans">
                <div class="balans-header">
                    <span class="balans-header-label"></span>
                    <span class="balans-header-col">Beschikbaar</span>
                    <span class="balans-header-col">Geselecteerd</span>
                    <span class="balans-header-col">Verschil</span>
                </div>
                <div class="balans-row">
                    <span class="balans-label">🎓 Onderwijs</span>
                    <span class="balans-beschikbaar">${beschikbaarOnderwijs.toFixed(1)}u</span>
                    <span class="balans-geselecteerd">${totaalOnderwijs.toFixed(1)}u</span>
                    ${formatVerschil(verschilOnderwijs)}
                </div>
                <div class="balans-row">
                    <span class="balans-label">📋 Taken</span>
                    <span class="balans-beschikbaar">${beschikbaarTaken.toFixed(1)}u</span>
                    <span class="balans-geselecteerd">${totaalTaakuren.toFixed(1)}u</span>
                    ${formatVerschil(verschilTaken)}
                </div>
                <div class="balans-row balans-verschil-totaal">
                    <span class="balans-label ${verschilTotaal >= 0 ? 'uren-over' : 'uren-tekort'}">${verschilTotaal >= 0 ? 'Uren over' : 'Uren tekort'}</span>
                    <span class="balans-beschikbaar">${beschikbareUren.toFixed(1)}u</span>
                    <span class="balans-geselecteerd">${totaleInzet.toFixed(1)}u</span>
                    ${formatVerschil(verschilTotaal)}
                </div>
            </div>
        `;
        layoutContainer.appendChild(totaleInzetContainer);
    }
}

function renderMijnBlokjesPerVak(blokjes, periodeKey) {
    if (blokjes.length === 0) return '';

    // Group by vak AND klas
    const perVakKlas = {};
    blokjes.forEach(b => {
        const key = `${b.vakId}-${b.klas}`;
        if (!perVakKlas[key]) {
            perVakKlas[key] = {
                vakId: b.vakId,
                vakNaam: b.vakNaam,
                klas: b.klas,
                kleur: b.baseKleur || b.kleur,
                items: []
            };
        }
        perVakKlas[key].items.push(b);
    });

    // Sort entries: 1) by leerjaar, 2) by unit count (desc), 3) by class name (asc)
    const sortedEntries = Object.values(perVakKlas).sort((a, b) => {
        const vakA = state.vakken.find(v => v.id === a.vakId);
        const vakB = state.vakken.find(v => v.id === b.vakId);

        // 1. Sort by leerjaar
        const leerjaarA = vakA ? vakA.leerjaar : 0;
        const leerjaarB = vakB ? vakB.leerjaar : 0;
        if (leerjaarA !== leerjaarB) return leerjaarA - leerjaarB;

        // 2. Sort by unit count (descending - largest first)
        const countA = a.items.length;
        const countB = b.items.length;
        if (countA !== countB) return countB - countA;

        // 3. Sort by class name (ascending)
        return a.klas.localeCompare(b.klas, 'nl');
    });

    return sortedEntries.map(entry => {
        const vak = state.vakken.find(v => v.id === entry.vakId);
        const isSplitsbaar = vak ? vak.splitsbaar !== false : true;

        // Calculate total units for this vak/klas/periode
        let totalUnits = 0;
        if (vak) {
            if (periodeKey.startsWith('OW')) {
                const owNum = parseInt(periodeKey.substring(2));
                totalUnits = vak.ontwikkelweken ? (vak.ontwikkelweken[owNum] || 0) : 0;
            } else {
                const pNum = parseInt(periodeKey.substring(1));
                totalUnits = vak.periodes ? (vak.periodes[pNum] || 0) : 0;
            }
        }

        const mijnCount = entry.items.length;
        const isPartial = mijnCount < totalUnits;

        // Find other teachers who have units of this vak/klas/periode
        let sharedWithNames = [];
        if (isPartial && isSplitsbaar) {
            const otherToewijzingen = state.toewijzingen.filter(t => {
                if (t.docentId === state.geselecteerdeDocent) return false;
                // Check if same vak/klas/periode
                const blokjePrefix = `${entry.vakId}-${entry.klas}-${periodeKey}-`;
                return t.blokjeId.startsWith(blokjePrefix);
            });

            const otherDocentIds = [...new Set(otherToewijzingen.map(t => t.docentId))];
            sharedWithNames = otherDocentIds.map(id => {
                const docent = state.docenten.find(d => d.id === id);
                return docent ? docent.naam : 'Onbekend';
            });
        }

        // Build display info - combine count and calculation on same line
        let countText = '';
        if (!isSplitsbaar) {
            countText = `${mijnCount} eenheden`;
        } else if (isPartial) {
            countText = `${mijnCount} van ${totalUnits} eenheden`;
        } else {
            countText = `${mijnCount} eenheden (volledig)`;
        }

        let sharedDisplay = '';
        if (sharedWithNames.length > 0) {
            sharedDisplay = `<div class="mijn-shared-with">Gedeeld met: ${sharedWithNames.map(n => escapeHtml(n)).join(', ')}</div>`;
        }

        // Calculate klokuren (per week)
        // Klokuren = eenheden × 0.5 (per week)
        const klokuren = mijnCount * 0.5;

        const berekenText = `${mijnCount} eenheden = ${klokuren.toFixed(1)} klokuren`;

        return `
            <div class="mijn-vak-block" style="border-left-color: ${entry.kleur}">
                <div class="mijn-vak-header">
                    <span class="mijn-vak-color" style="background: ${entry.kleur}"></span>
                    <span class="mijn-vak-naam">${escapeHtml(entry.vakNaam)}</span>
                    <span class="mijn-vak-klas">${entry.klas}</span>
                </div>
                <div class="mijn-vak-details">
                    <span class="mijn-vak-berekening">${berekenText}</span>
                </div>
                ${sharedDisplay}
            </div>
        `;
    }).join('');
}

// Render tasks for the selected docent in Mijn Overzicht
function renderMijnTaken() {
    const container = document.getElementById('taken-grid');
    if (!container) return { totaalTaakuren: 0 };

    if (!state.geselecteerdeDocent) {
        container.innerHTML = '<p class="empty-state">Selecteer een teamlid om taken te zien</p>';
        return { totaalTaakuren: 0 };
    }

    // Get tasks for this docent (either directly selected or "voor iedereen")
    const mijnTaken = state.taken.filter(taak => {
        if (taak.voorIedereen) return true;
        return state.docentTaken.some(dt =>
            dt.docentId === state.geselecteerdeDocent &&
            dt.taakId === taak.id
        );
    });

    if (mijnTaken.length === 0) {
        container.innerHTML = '<p class="empty-state">Geen taken geselecteerd</p>';
        return { totaalTaakuren: 0 };
    }

    // Calculate totaal taakuren
    let totaalTaakuren = 0;

    // Get docent for FTE calculation
    const docent = state.docenten.find(d => d.id === state.geselecteerdeDocent);
    const nettoFTE = docent ? (docent.aanstellingBruto ?? 1.0) - (docent.inhouding ?? 0) : 1.0;

    container.innerHTML = mijnTaken.map(taak => {
        let totaalUren = Object.values(taak.urenPerPeriode).reduce((a, b) => a + b, 0);
        // Apply naarRato if set
        if (taak.naarRato) {
            totaalUren = totaalUren * nettoFTE;
        }
        totaalTaakuren += totaalUren;
        const kleur = taak.kleur || '#6366f1';
        const isVoorIedereen = taak.voorIedereen;

        // Get ALL docents who have this task
        let alleDocentenDieTaakHebben = [];
        if (isVoorIedereen) {
            alleDocentenDieTaakHebben = state.docenten.map(d => ({ id: d.id, naam: d.naam }));
        } else {
            alleDocentenDieTaakHebben = state.docentTaken
                .filter(dt => dt.taakId === taak.id)
                .map(dt => {
                    const docent = state.docenten.find(d => d.id === dt.docentId);
                    return { id: dt.docentId, naam: docent ? docent.naam : 'Onbekend' };
                });
        }

        const totaalAantalDocenten = alleDocentenDieTaakHebben.length;
        const isMaxOverschreden = taak.maxDocenten && totaalAantalDocenten > taak.maxDocenten;
        const overschrijding = isMaxOverschreden ? totaalAantalDocenten - taak.maxDocenten : 0;
        const isExactVerkeerd = taak.exactDocenten && totaalAantalDocenten !== taak.exactDocenten;
        const exactVerschil = taak.exactDocenten ? totaalAantalDocenten - taak.exactDocenten : 0;

        // Build constraint text for header
        const constraints = [];
        if (isVoorIedereen) {
            constraints.push('voor alle teamleden');
        } else if (taak.exactDocenten) {
            constraints.push(`exact ${taak.exactDocenten} ${taak.exactDocenten === 1 ? 'teamlid' : 'teamleden'}`);
        } else if (taak.maxDocenten) {
            constraints.push(`max ${taak.maxDocenten} ${taak.maxDocenten === 1 ? 'teamlid' : 'teamleden'}`);
        }
        if (taak.naarRato) {
            constraints.push('naar rato');
        }
        const constraintText = constraints.length > 0
            ? `<span class="max-docenten-info">(${constraints.join('; ')})</span>`
            : '';

        // Build docenten text with warnings
        let docentenText = '';
        const alleNamen = alleDocentenDieTaakHebben.map(d => d.naam);

        if (!isVoorIedereen && alleNamen.length > 0) {
            if (isMaxOverschreden) {
                const teamlidText = overschrijding === 1 ? 'teamlid' : 'teamleden';
                docentenText = `⚠️ Geselecteerd door: <strong>${alleNamen.join(', ')}</strong> <span class="max-overschreden">(${overschrijding} ${teamlidText} te veel)</span>`;
            } else if (isExactVerkeerd && exactVerschil > 0) {
                const teamlidText = exactVerschil === 1 ? 'teamlid' : 'teamleden';
                docentenText = `⚠️ Geselecteerd door: <strong>${alleNamen.join(', ')}</strong> <span class="max-overschreden">(${exactVerschil} ${teamlidText} te veel)</span>`;
            } else if (isExactVerkeerd && exactVerschil < 0) {
                const tekort = Math.abs(exactVerschil);
                const teamlidText = tekort === 1 ? 'teamlid' : 'teamleden';
                docentenText = `⚠️ Geselecteerd door: <strong>${alleNamen.join(', ')}</strong> <span class="max-overschreden">(${tekort} ${teamlidText} te weinig)</span>`;
            } else {
                docentenText = `Geselecteerd door: <strong>${alleNamen.join(', ')}</strong>`;
            }
        }

        return `
            <div class="taak-selectie-item selected" style="border-left: 3px solid ${kleur}">
                <div class="taak-selectie-icon-wrapper">
                    <div class="taak-doc-icon taak-doc-icon-small" style="background: ${kleur}">
                        <div class="taak-doc-fold"></div>
                        <div class="taak-doc-lines">
                            <span></span><span></span><span></span>
                        </div>
                    </div>
                </div>
                <div class="taak-selectie-info">
                    <div class="taak-selectie-header">
                        <span class="taak-selectie-naam">${escapeHtml(taak.naam)} ${constraintText}</span>
                    </div>
                    <div class="taak-selectie-meta">
                        <span>⏱️ ${totaalUren.toFixed(1)}u totaal</span>
                        <span class="taak-periodes-inline">P1: ${taak.urenPerPeriode[1].toFixed(1)} • P2: ${taak.urenPerPeriode[2].toFixed(1)} • P3: ${taak.urenPerPeriode[3].toFixed(1)} • P4: ${taak.urenPerPeriode[4].toFixed(1)}</span>
                    </div>
                    ${docentenText ? `<div class="taak-selectie-docenten">${docentenText}</div>` : ''}
                </div>
            </div>
        `;
    }).join('');

    return { totaalTaakuren };
}

function renderBlokje(blokje, draggable = true) {
    // Check for conflicts
    const conflictDocent = getConflictDocent(blokje.id);
    const hasConflict = conflictDocent !== null;

    // Calculate text color based on background brightness
    const textColor = getContrastColor(blokje.kleur);

    return `
        <div class="blokje ${hasConflict ? 'blokje-conflict' : ''}" 
             draggable="${draggable}"
             data-blokje-id="${blokje.id}"
             ondragstart="handleDragStart(event)"
             ondragend="handleDragEnd(event)"
             style="background: ${blokje.kleur}; color: ${textColor}">
            <span class="blokje-vak">${escapeHtml(blokje.vakNaam)}</span>
            <span class="blokje-klas">${blokje.klas} • P${blokje.periode}</span>
            ${hasConflict ? `<span class="conflict-info">Ook: ${escapeHtml(conflictDocent)}</span>` : ''}
        </div>
    `;
}

function getConflictDocent(blokjeId) {
    const toewijzingen = state.toewijzingen.filter(t => t.blokjeId === blokjeId);
    if (toewijzingen.length <= 1) return null;

    // Find the other docent (not the currently selected one)
    const otherToewijzing = toewijzingen.find(t => t.docentId !== state.geselecteerdeDocent);
    if (otherToewijzing) {
        const docent = state.docenten.find(d => d.id === otherToewijzing.docentId);
        return docent ? docent.naam : null;
    }
    return null;
}

// ============================================
// DRAG AND DROP
// ============================================

let draggedBlokjeId = null;

function handleDragStart(event) {
    draggedBlokjeId = event.target.dataset.blokjeId;
    event.target.classList.add('dragging');
    event.dataTransfer.effectAllowed = 'move';
}

function handleDragEnd(event) {
    event.target.classList.remove('dragging');
    document.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));
}

function handleDragOver(event) {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    event.currentTarget.classList.add('drag-over');
}

function handleDrop(event, target, periode = null) {
    event.preventDefault();
    event.currentTarget.classList.remove('drag-over');

    if (!draggedBlokjeId) return;

    if (target === 'pool') {
        // Remove from docent - always allowed
        state.toewijzingen = state.toewijzingen.filter(t =>
            !(t.blokjeId === draggedBlokjeId && t.docentId === state.geselecteerdeDocent)
        );
    } else if (target === 'periode' && state.geselecteerdeDocent) {
        // Get the blokje's designated period from its ID
        const allBlokjes = generateAllBlokjes();
        const blokje = allBlokjes.find(b => b.id === draggedBlokjeId);

        if (!blokje) {
            draggedBlokjeId = null;
            return;
        }

        // Check if the target period matches the blokje's period
        if (blokje.periode !== periode) {
            alert(`Dit blokje hoort bij periode ${blokje.periode} en kan niet in periode ${periode} geplaatst worden.`);
            draggedBlokjeId = null;
            return;
        }

        // Check if already assigned to this docent
        const existing = state.toewijzingen.find(t =>
            t.blokjeId === draggedBlokjeId && t.docentId === state.geselecteerdeDocent
        );

        if (existing) {
            // Already in correct period (periode match checked above)
            existing.periode = periode;
        } else {
            // Add new toewijzing
            state.toewijzingen.push({
                blokjeId: draggedBlokjeId,
                docentId: state.geselecteerdeDocent,
                periode: periode
            });
        }
    }

    draggedBlokjeId = null;
    saveToLocalStorage();
    renderVerdelingView();
}

// Make functions globally available
window.handleDragStart = handleDragStart;
window.handleDragEnd = handleDragEnd;
window.handleDragOver = handleDragOver;
window.handleDrop = handleDrop;

// ============================================
// DASHBOARD
// ============================================

let dashboardState = {
    currentNiveau: 1,
    selectedLeerjaar: 'alle',
    onlyOpen: false
};

function toggleDashboardOnlyOpen() {
    dashboardState.onlyOpen = !dashboardState.onlyOpen;
    const btn = document.getElementById('filter-only-open-btn');
    if (btn) btn.classList.toggle('active', dashboardState.onlyOpen);
    renderDashboardLessen();
}
window.toggleDashboardOnlyOpen = toggleDashboardOnlyOpen;

function filterDashboardToKlas(leerjaarNaam, klas) {
    const ljSel = document.getElementById('filter-leerjaar');
    const klasSel = document.getElementById('filter-klas');
    if (!ljSel || !klasSel) return;

    if (ljSel.value === leerjaarNaam && klasSel.value === klas) {
        // Clicking the already-filtered class zooms back out to that leerjaar
        klasSel.value = 'alle';
    } else {
        ljSel.value = leerjaarNaam;
        updateFilterKlassen();
        updateFilterVakken();
        klasSel.value = klas;
    }
    renderDashboardLessen();
}
window.filterDashboardToKlas = filterDashboardToKlas;

function switchDashboardNiveau(niveau) {
    dashboardState.currentNiveau = niveau;

    // Update tab styling
    document.querySelectorAll('.dashboard-niveau-tab').forEach(tab => {
        tab.classList.toggle('active', parseInt(tab.dataset.niveau) === niveau);
    });

    // Show/hide niveau containers
    document.querySelectorAll('.dashboard-niveau').forEach(container => {
        container.classList.remove('active');
    });
    document.getElementById(`dashboard-niveau-${niveau}`).classList.add('active');

    // Show/hide leerjaar dropdown (only visible on Lessen tab)
    const leerjaarDropdown = document.getElementById('dashboard-leerjaar-select');
    if (leerjaarDropdown) {
        leerjaarDropdown.style.display = niveau === 1 ? 'block' : 'none';
    }

    // Show/hide lessen progress bar (only visible on Lessen tab)
    const progressContainer = document.getElementById('dashboard-progress-container');
    if (progressContainer) {
        progressContainer.style.display = niveau === 1 ? 'flex' : 'none';
    }

    // Show/hide taken progress bar (only visible on Taken tab)
    const takenProgressContainer = document.getElementById('dashboard-taken-progress-container');
    if (takenProgressContainer) {
        takenProgressContainer.style.display = niveau === 2 ? 'flex' : 'none';
    }

    // Show/hide filter dropdowns (only visible on Lessen tab)
    const filtersContainer = document.querySelector('.dashboard-filters');
    if (filtersContainer) {
        filtersContainer.style.display = niveau === 1 ? 'flex' : 'none';
    }

    // Render the appropriate niveau
    switch (niveau) {
        case 1:
            renderDashboardLessen();
            break;
        case 2:
            renderDashboardTaken();
            break;
        case 3:
            renderDashboardPvi();
            break;
    }
    if (typeof renderUrenbonnetje === 'function') {
        renderUrenbonnetje();
    }
}

// Make switchDashboardNiveau globally available
window.switchDashboardNiveau = switchDashboardNiveau;

function renderDashboard() {
    // Render the current niveau
    switchDashboardNiveau(dashboardState.currentNiveau);
}

// ============================================
// NIVEAU 3: DUMMY PVI's (Extended Cards)
// ============================================

function renderDashboardPvi() {
    const container = document.getElementById('dashboard-pvi-grid');

    if (state.docenten.length === 0) {
        container.innerHTML = '<p class="empty-state">Voeg teamleden toe om het overzicht te zien</p>';
        return;
    }

    const BESCHIKBAAR_PER_FTE = 1600;
    const allBlokjes = generateAllBlokjes();

    // Sort docenten by second letter onwards
    const sortedDocenten = [...state.docenten].sort((a, b) =>
        a.naam.substring(1).localeCompare(b.naam.substring(1))
    );

    // Collect all unique taken
    const alleTaken = [...state.taken].sort((a, b) => a.naam.localeCompare(b.naam, 'nl'));

    // Build table header - group header for sections
    let groupHeaderHtml = '<tr class="pvi-group-header-row">';
    groupHeaderHtml += '<th></th>'; // Teamlid
    groupHeaderHtml += '<th colspan="6" class="pvi-group-blue">Aanstelling</th>';
    groupHeaderHtml += '<th colspan="2" class="pvi-group-orange">Inzet</th>';
    groupHeaderHtml += '<th colspan="4" class="pvi-group-calc">Berekening</th>';
    groupHeaderHtml += '<th colspan="5" class="pvi-group-yellow">Lessen (eenheden)</th>';
    groupHeaderHtml += '<th class="pvi-group-taken">Taken (klokuren)</th>';
    groupHeaderHtml += '</tr>';

    // Build table header - column headers
    let headerHtml = '<tr class="pvi-header-row">';
    headerHtml += '<th class="pvi-naam-header">Teamlid</th>';

    // Sectie 1: FTE Info (blauw)
    headerHtml += '<th class="pvi-section-blue">Bruto FTE</th>';
    headerHtml += '<th class="pvi-section-blue">Inhouding</th>';
    headerHtml += '<th class="pvi-section-blue">Netto FTE</th>';
    headerHtml += '<th class="pvi-section-blue">Netto uren</th>';
    headerHtml += '<th class="pvi-section-blue">75% Onderwijs</th>';
    headerHtml += '<th class="pvi-section-blue">25% Taken</th>';

    // Sectie 2: Inzet (oranje)
    headerHtml += '<th class="pvi-section-orange">Inzet onderwijs</th>';
    headerHtml += '<th class="pvi-section-orange">Inzet taken</th>';

    // Sectie 3: Berekening
    headerHtml += '<th class="pvi-section-calc">Δ Onderwijs</th>';
    headerHtml += '<th class="pvi-section-calc">Δ Taken</th>';
    headerHtml += '<th class="pvi-section-calc">Verschil</th>';
    headerHtml += '<th class="pvi-section-calc">in FTE</th>';

    // Sectie 4: Lessen samenvatting per periode (geel)
    headerHtml += '<th class="pvi-section-yellow">P1</th>';
    headerHtml += '<th class="pvi-section-yellow">P2</th>';
    headerHtml += '<th class="pvi-section-yellow">P3</th>';
    headerHtml += '<th class="pvi-section-yellow">P4</th>';
    headerHtml += '<th class="pvi-section-yellow">OW</th>';

    // Sectie 5: Taken samenvatting
    headerHtml += '<th class="pvi-section-taken">Samenvatting</th>';

    headerHtml += '</tr>';

    // Build rows per docent
    let rowsHtml = sortedDocenten.map(docent => {
        // FTE calculations
        const brutoFTE = docent.aanstellingBruto ?? 1.0;
        const inhouding = docent.inhouding ?? 0;
        const nettoFTE = brutoFTE - inhouding;
        const beschikbareUren = nettoFTE * BESCHIKBAAR_PER_FTE;
        const onderwijsBeschikbaar = beschikbareUren * 0.75;
        const takenBeschikbaar = beschikbareUren * 0.25;

        // Get docent toewijzingen
        const docentToewijzingen = state.toewijzingen.filter(t => t.docentId === docent.id);
        let onderwijsGeselecteerd = 0;

        [1, 2, 3, 4].forEach(periode => {
            const basiswekenAantal = state.basisweken[periode] || 8;
            const ow1 = (periode - 1) * 2 + 1;
            const ow2 = (periode - 1) * 2 + 2;

            const periodeBlokjes = docentToewijzingen
                .filter(t => {
                    const pStr = t.periode?.toString() || '';
                    return pStr === 'P' + periode || pStr === String(periode);
                })
                .map(t => allBlokjes.find(b => b.id === t.blokjeId))
                .filter(b => b);

            const ow1Blokjes = docentToewijzingen
                .filter(t => t.periode === 'OW' + ow1)
                .map(t => allBlokjes.find(b => b.id === t.blokjeId))
                .filter(b => b);

            const ow2Blokjes = docentToewijzingen
                .filter(t => t.periode === 'OW' + ow2)
                .map(t => allBlokjes.find(b => b.id === t.blokjeId))
                .filter(b => b);

            periodeBlokjes.forEach(b => {
                const vak = state.vakken.find(v => v.id === b.vakId);
                const factor = (vak && vak.opslagfactor !== undefined) ? vak.opslagfactor : 40;
                onderwijsGeselecteerd += 0.5 * basiswekenAantal * (1 + factor / 100);
            });
            [...ow1Blokjes, ...ow2Blokjes].forEach(b => {
                const vak = state.vakken.find(v => v.id === b.vakId);
                const factor = (vak && vak.opslagfactor !== undefined) ? vak.opslagfactor : 40;
                onderwijsGeselecteerd += 0.5 * (1 + factor / 100);
            });
        });

        // Calculate taken geselecteerd
        let takenGeselecteerd = 0;
        const mijnTaken = state.taken.filter(taak => {
            if (taak.voorIedereen) return true;
            return state.docentTaken.some(dt => dt.docentId === docent.id && dt.taakId === taak.id);
        });

        mijnTaken.forEach(taak => {
            let uren = Object.values(taak.urenPerPeriode).reduce((a, b) => a + b, 0);
            if (taak.naarRato) {
                uren = uren * nettoFTE;
            }
            takenGeselecteerd += uren;
        });

        // Calculate differences
        const onderwijsVerschil = onderwijsBeschikbaar - onderwijsGeselecteerd;
        const takenVerschil = takenBeschikbaar - takenGeselecteerd;
        const totaalVerschil = onderwijsVerschil + takenVerschil;

        // Format verschil with class
        const formatVerschil = (val) => {
            const cls = val >= 0 ? 'pvi-positief' : 'pvi-negatief';
            const sign = val >= 0 ? '+' : '';
            return '<span class="' + cls + '">' + sign + val.toFixed(1) + '</span>';
        };

        // Build lesson summaries per period - grouped by leerjaar
        const buildLessenSummary = (periodeFilter) => {
            const lessenMap = {};
            docentToewijzingen.filter(periodeFilter).forEach(t => {
                const blokje = allBlokjes.find(b => b.id === t.blokjeId);
                if (!blokje) return;
                const vak = state.vakken.find(v => v.id === blokje.vakId);
                if (!vak) return;
                const leerjaar = vak.leerjaar || '';
                const key = vak.naam + ' ' + blokje.klas;
                if (!lessenMap[leerjaar]) lessenMap[leerjaar] = {};
                lessenMap[leerjaar][key] = (lessenMap[leerjaar][key] || 0) + 1;
            });

            // Sort leerjaren and build output with separators
            const sortedLeerjaren = Object.keys(lessenMap).sort((a, b) => a.localeCompare(b, 'nl', { numeric: true }));
            return sortedLeerjaren.map(lj => {
                return Object.entries(lessenMap[lj])
                    .sort((a, b) => a[0].localeCompare(b[0], 'nl', { numeric: true }))
                    .map(([les, cnt]) => les + ' (' + cnt + ')')
                    .join('<br>');
            }).join('<hr class="pvi-sep">');
        };

        const p1Summary = buildLessenSummary(t => t.periode === 'P1' || t.periode === '1');
        const p2Summary = buildLessenSummary(t => t.periode === 'P2' || t.periode === '2');
        const p3Summary = buildLessenSummary(t => t.periode === 'P3' || t.periode === '3');
        const p4Summary = buildLessenSummary(t => t.periode === 'P4' || t.periode === '4');
        const owSummary = buildLessenSummary(t => t.periode && t.periode.toString().startsWith('OW'));

        // Build row
        let row = '<tr class="pvi-data-row">';
        row += '<td class="pvi-naam-cel">' + escapeHtml(docent.naam) + '</td>';

        // Sectie 1: FTE
        row += '<td class="pvi-blue">' + brutoFTE.toFixed(2) + '</td>';
        row += '<td class="pvi-blue">' + inhouding.toFixed(2) + '</td>';
        row += '<td class="pvi-blue">' + nettoFTE.toFixed(2) + '</td>';
        row += '<td class="pvi-blue">' + beschikbareUren.toFixed(0) + '</td>';
        row += '<td class="pvi-blue">' + onderwijsBeschikbaar.toFixed(0) + '</td>';
        row += '<td class="pvi-blue">' + takenBeschikbaar.toFixed(0) + '</td>';

        // Sectie 2: Inzet
        row += '<td class="pvi-orange">' + onderwijsGeselecteerd.toFixed(1) + '</td>';
        row += '<td class="pvi-orange">' + takenGeselecteerd.toFixed(1) + '</td>';

        // Sectie 3: Berekening
        row += '<td class="pvi-calc">' + formatVerschil(onderwijsVerschil) + '</td>';
        row += '<td class="pvi-calc">' + formatVerschil(takenVerschil) + '</td>';
        row += '<td class="pvi-calc pvi-verschil-totaal">' + formatVerschil(totaalVerschil) + '</td>';

        // Verschil in FTE
        const verschilInFTE = totaalVerschil / BESCHIKBAAR_PER_FTE;
        const fteCls = verschilInFTE >= 0 ? 'pvi-positief' : 'pvi-negatief';
        const fteSign = verschilInFTE >= 0 ? '+' : '';
        row += '<td class="pvi-calc"><span class="' + fteCls + '">' + fteSign + verschilInFTE.toFixed(2) + '</span></td>';

        // Sectie 4: Lessen samenvatting per periode
        row += '<td class="pvi-yellow pvi-summary">' + p1Summary + '</td>';
        row += '<td class="pvi-yellow pvi-summary">' + p2Summary + '</td>';
        row += '<td class="pvi-yellow pvi-summary">' + p3Summary + '</td>';
        row += '<td class="pvi-yellow pvi-summary">' + p4Summary + '</td>';
        row += '<td class="pvi-yellow pvi-summary">' + owSummary + '</td>';

        // Sectie 5: Taken samenvatting
        const takenSummary = mijnTaken
            .map(taak => {
                let uren = Object.values(taak.urenPerPeriode).reduce((a, b) => a + b, 0);
                if (taak.naarRato) {
                    uren = uren * nettoFTE;
                }
                return taak.naam + ' (' + uren.toFixed(1) + ')';
            })
            .join(', ');
        row += '<td class="pvi-taken pvi-summary">' + escapeHtml(takenSummary) + '</td>';

        row += '</tr>';
        return row;
    }).join('');

    // Build complete table
    container.innerHTML = '<div class="pvi-tabel-container"><table class="pvi-tabel"><thead>' + groupHeaderHtml + headerHtml + '</thead><tbody>' + rowsHtml + '</tbody></table></div>';
}

// ============================================
// EXCEL EXPORT FOR PVI TABLE
// ============================================

function exportPviToExcel() {
    if (!window.XLSX) {
        alert('Excel export library niet geladen. Controleer je internetverbinding.');
        return;
    }

    const allBlokjes = generateAllBlokjes();
    const sortedDocenten = sortDocenten(state.docenten);

    if (sortedDocenten.length === 0) {
        alert('Geen teamleden om te exporteren.');
        return;
    }

    // Build data rows
    const data = [];

    // Header rows
    const groupHeader = ['', 'FTE Berekening', '', '', '', '', '', 'Inzet (u)', '', 'Verschil', '', '', 'Lessen per Periode', '', '', '', '', 'Taken'];
    const header = ['Docent', 'Bruto FTE', 'Inhouding', 'Netto FTE', 'Beschikb. (u)', 'Onderwijs (u)', 'Taken (u)', 'Onderwijs', 'Taken', 'Onderwijs', 'Taken', 'Totaal', 'P1', 'P2', 'P3', 'P4', 'OW', 'Toegewezen'];
    data.push(groupHeader);
    data.push(header);

    // Color mappings for columns
    const colorsPerColumn = {
        0: null, // Naam
        1: '3B82F6', 2: '3B82F6', 3: '3B82F6', 4: '3B82F6', 5: '3B82F6', 6: '3B82F6', // Blue FTE
        7: 'F59E0B', 8: 'F59E0B', // Orange Inzet
        9: null, 10: null, 11: null, // Verschil - will be colored by value
        12: '8B5CF6', 13: '8B5CF6', 14: '8B5CF6', 15: '8B5CF6', 16: '8B5CF6', // Purple Lessen
        17: '14B8A6' // Teal Taken
    };

    // Build docent rows
    sortedDocenten.forEach(docent => {
        const docentToewijzingen = state.toewijzingen.filter(t => t.docentId === docent.id);
        const mijnTaken = state.taken.filter(taak =>
            taak.voorIedereen ||
            state.docentTaken.some(dt => dt.docentId === docent.id && dt.taakId === taak.id)
        );

        const hrs = calculateDocentHours(docent);
        const brutoFTE = hrs.brutoFTE;
        const inhouding = hrs.inhouding;
        const nettoFTE = hrs.nettoFTE;
        const beschikbareUren = hrs.beschikbareUren;
        const onderwijsBeschikbaar = hrs.onderwijsBeschikbaar;
        const takenBeschikbaar = hrs.takenBeschikbaar;
        const onderwijsGeselecteerd = Number(hrs.onderwijsGeselecteerd.toFixed(1));
        const takenGeselecteerd = Number(hrs.takenGeselecteerd.toFixed(1));
        const onderwijsVerschil = Number(hrs.onderwijsVerschil.toFixed(1));
        const takenVerschil = Number(hrs.takenVerschil.toFixed(1));
        const totaalVerschil = Number(hrs.totaalVerschil.toFixed(1));

        // Build lessen summaries per period (with newlines instead of <br>)
        const buildLessenSummary = (periodeFilter) => {
            const lessenMap = {};
            docentToewijzingen.filter(periodeFilter).forEach(t => {
                const blokje = allBlokjes.find(b => b.id === t.blokjeId);
                if (!blokje) return;
                const vak = state.vakken.find(v => v.id === blokje.vakId);
                if (!vak) return;
                const leerjaar = vak.leerjaar || '';
                const key = vak.naam + ' ' + blokje.klas;
                if (!lessenMap[leerjaar]) lessenMap[leerjaar] = {};
                lessenMap[leerjaar][key] = (lessenMap[leerjaar][key] || 0) + 1;
            });

            const sortedLeerjaren = Object.keys(lessenMap).sort((a, b) => a.localeCompare(b, 'nl', { numeric: true }));
            return sortedLeerjaren.map(lj => {
                return Object.entries(lessenMap[lj])
                    .sort((a, b) => a[0].localeCompare(b[0], 'nl', { numeric: true }))
                    .map(([les, cnt]) => les + ' (' + cnt + ')')
                    .join('\n');
            }).join('\n\n'); // Double newline between leerjaren
        };

        const p1Summary = buildLessenSummary(t => t.periode === 'P1' || t.periode === '1');
        const p2Summary = buildLessenSummary(t => t.periode === 'P2' || t.periode === '2');
        const p3Summary = buildLessenSummary(t => t.periode === 'P3' || t.periode === '3');
        const p4Summary = buildLessenSummary(t => t.periode === 'P4' || t.periode === '4');
        const owSummary = buildLessenSummary(t => t.periode && t.periode.toString().startsWith('OW'));

        // Build taken summary
        const takenSummary = mijnTaken.map(taak => {
            let uren = Object.values(taak.urenPerPeriode || { 1: 0, 2: 0, 3: 0, 4: 0 }).reduce((a, b) => a + b, 0);
            if (taak.naarRato) uren = uren * nettoFTE;
            return taak.naam + ' (' + uren.toFixed(1) + ')';
        }).join('\n');

        const row = [
            docent.naam,
            brutoFTE,
            inhouding,
            nettoFTE,
            Math.round(beschikbareUren),
            Math.round(onderwijsBeschikbaar),
            Math.round(takenBeschikbaar),
            onderwijsGeselecteerd,
            takenGeselecteerd,
            onderwijsVerschil,
            takenVerschil,
            totaalVerschil,
            p1Summary,
            p2Summary,
            p3Summary,
            p4Summary,
            owSummary,
            takenSummary
        ];

        data.push(row);
    });

    // Create workbook and worksheet
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet(data);

    // Calculate auto-fit column widths based on content
    const colWidths = [];
    data.forEach((row, rowIdx) => {
        row.forEach((cell, colIdx) => {
            const cellValue = cell ? cell.toString() : '';
            // For multiline cells, get the longest line
            const lines = cellValue.split('\n');
            const maxLineLength = Math.max(...lines.map(l => l.length));
            // Add some padding
            const width = Math.min(Math.max(maxLineLength + 2, 8), 50);
            if (!colWidths[colIdx] || width > colWidths[colIdx]) {
                colWidths[colIdx] = width;
            }
        });
    });

    // Set column widths
    ws['!cols'] = colWidths.map(w => ({ wch: w }));

    // Apply row heights for header rows
    ws['!rows'] = [
        { hpt: 25 }, // Group header
        { hpt: 30 }  // Column header
    ];

    // Apply cell styles (borders, bold headers, colors)
    const range = XLSX.utils.decode_range(ws['!ref']);

    // Define border style
    const thinBorder = {
        top: { style: 'thin', color: { rgb: '000000' } },
        bottom: { style: 'thin', color: { rgb: '000000' } },
        left: { style: 'thin', color: { rgb: '000000' } },
        right: { style: 'thin', color: { rgb: '000000' } }
    };

    // Apply styles to each cell
    for (let R = range.s.r; R <= range.e.r; R++) {
        for (let C = range.s.c; C <= range.e.c; C++) {
            const cellRef = XLSX.utils.encode_cell({ r: R, c: C });
            if (!ws[cellRef]) {
                ws[cellRef] = { v: '', t: 's' };
            }

            // Initialize cell style
            if (!ws[cellRef].s) ws[cellRef].s = {};

            // Apply borders to all cells
            ws[cellRef].s.border = thinBorder;

            // Header rows (0 and 1)
            if (R === 0 || R === 1) {
                ws[cellRef].s.font = { bold: true, color: { rgb: 'FFFFFF' } };
                ws[cellRef].s.alignment = { horizontal: 'center', vertical: 'center', wrapText: true };

                // Group header colors based on column
                if (R === 0) {
                    if (C >= 1 && C <= 6) {
                        ws[cellRef].s.fill = { fgColor: { rgb: '3B82F6' } }; // Blue - FTE
                    } else if (C >= 7 && C <= 8) {
                        ws[cellRef].s.fill = { fgColor: { rgb: 'F59E0B' } }; // Orange - Inzet
                    } else if (C >= 9 && C <= 11) {
                        ws[cellRef].s.fill = { fgColor: { rgb: '6B7280' } }; // Gray - Verschil
                    } else if (C >= 12 && C <= 16) {
                        ws[cellRef].s.fill = { fgColor: { rgb: '8B5CF6' } }; // Purple - Lessen
                    } else if (C === 17) {
                        ws[cellRef].s.fill = { fgColor: { rgb: '14B8A6' } }; // Teal - Taken
                    } else {
                        ws[cellRef].s.fill = { fgColor: { rgb: '374151' } }; // Dark gray
                    }
                }

                // Column header
                if (R === 1) {
                    if (C >= 1 && C <= 6) {
                        ws[cellRef].s.fill = { fgColor: { rgb: '60A5FA' } }; // Lighter blue
                    } else if (C >= 7 && C <= 8) {
                        ws[cellRef].s.fill = { fgColor: { rgb: 'FBBF24' } }; // Lighter orange
                    } else if (C >= 9 && C <= 11) {
                        ws[cellRef].s.fill = { fgColor: { rgb: '9CA3AF' } }; // Lighter gray
                    } else if (C >= 12 && C <= 16) {
                        ws[cellRef].s.fill = { fgColor: { rgb: 'A78BFA' } }; // Lighter purple
                    } else if (C === 17) {
                        ws[cellRef].s.fill = { fgColor: { rgb: '2DD4BF' } }; // Lighter teal
                    } else {
                        ws[cellRef].s.fill = { fgColor: { rgb: '4B5563' } }; // Medium gray
                    }
                }
            } else {
                // Data rows
                ws[cellRef].s.alignment = { vertical: 'top', wrapText: true };

                // Verschil columns - color based on value
                if (C >= 9 && C <= 11) {
                    const cellValue = ws[cellRef].v;
                    if (typeof cellValue === 'number') {
                        if (cellValue >= 0) {
                            ws[cellRef].s.font = { color: { rgb: '10B981' } }; // Green
                        } else {
                            ws[cellRef].s.font = { color: { rgb: 'EF4444' } }; // Red
                        }
                    }
                }

                // Light background colors for sections
                if (C >= 1 && C <= 6) {
                    ws[cellRef].s.fill = { fgColor: { rgb: 'EFF6FF' } }; // Very light blue
                } else if (C >= 7 && C <= 8) {
                    ws[cellRef].s.fill = { fgColor: { rgb: 'FEF3C7' } }; // Very light orange
                } else if (C >= 12 && C <= 16) {
                    ws[cellRef].s.fill = { fgColor: { rgb: 'F5F3FF' } }; // Very light purple
                } else if (C === 17) {
                    ws[cellRef].s.fill = { fgColor: { rgb: 'F0FDFA' } }; // Very light teal
                }
            }
        }
    }

    XLSX.utils.book_append_sheet(wb, ws, 'Dummy PvI');

    // Generate filename with date
    const dateStr = new Date().toISOString().split('T')[0];
    const filename = `Werkverdelingsapp_PvI_${dateStr}.xlsx`;

    // Download - use bookType xlsx with cellStyles
    XLSX.writeFile(wb, filename, { cellStyles: true });
}


// ============================================
// NIVEAU 1: LESSEN COMPACT OVERVIEW
// ============================================

// Update leerjaar filter dropdown
function updateFilterLeerjaren() {
    const select = document.getElementById('filter-leerjaar');
    if (!select) return;

    const leerjaarNamen = [...new Set(state.leerjaren.map(l => l.naam))].sort((a, b) => a.localeCompare(b, 'nl'));
    const currentValue = select.value;

    select.innerHTML = '<option value="alle">Alle leerjaren</option>' +
        leerjaarNamen.map(naam => `<option value="${naam}">${naam}</option>`).join('');

    // Restore selection if still valid
    if (leerjaarNamen.includes(currentValue)) {
        select.value = currentValue;
    }
}

// Update klas filter dropdown based on selected leerjaar
function updateFilterKlassen() {
    const leerjaarSelect = document.getElementById('filter-leerjaar');
    const klasSelect = document.getElementById('filter-klas');
    if (!klasSelect) return;

    const selectedLeerjaar = leerjaarSelect?.value || 'alle';
    const currentKlasValue = klasSelect.value;

    let klassen = [];
    if (selectedLeerjaar === 'alle') {
        // Get all klassen from all leerjaren
        state.leerjaren.forEach(l => {
            (l.klassen || []).forEach(k => {
                if (!klassen.includes(k)) klassen.push(k);
            });
        });
    } else {
        // Get klassen from selected leerjaar only
        const leerjaar = state.leerjaren.find(l => l.naam === selectedLeerjaar);
        klassen = leerjaar?.klassen || [];
    }

    klassen.sort();

    klasSelect.innerHTML = '<option value="alle">Alle klassen</option>' +
        klassen.map(k => `<option value="${k}">${k}</option>`).join('');

    // Restore selection if still valid
    if (klassen.includes(currentKlasValue)) {
        klasSelect.value = currentKlasValue;
    } else {
        klasSelect.value = 'alle';
    }
}
window.updateFilterKlassen = updateFilterKlassen;

// Update vak filter dropdown based on selected leerjaar and weektype
function updateFilterVakken() {
    const leerjaarSelect = document.getElementById('filter-leerjaar');
    const weektypeSelect = document.getElementById('filter-weektype');
    const vakSelect = document.getElementById('filter-vak');
    if (!vakSelect) return;

    const selectedLeerjaar = leerjaarSelect?.value || 'alle';
    const selectedWeektype = weektypeSelect?.value || 'alle';
    const currentVakValue = vakSelect.value;

    // Filter vakken by leerjaar first
    let filteredVakken = selectedLeerjaar === 'alle'
        ? state.vakken
        : state.vakken.filter(v => v.leerjaar === selectedLeerjaar);

    // Further filter by weektype
    if (selectedWeektype === 'basis') {
        // Only vakken that have basisweken (periodes > 0)
        filteredVakken = filteredVakken.filter(v => {
            return [1, 2, 3, 4].some(p => (v.periodes?.[p] || 0) > 0);
        });
    } else if (selectedWeektype === 'ow') {
        // Only vakken that have ontwikkelweken (any OW > 0)
        filteredVakken = filteredVakken.filter(v => {
            return [1, 2, 3, 4, 5, 6, 7, 8].some(ow => (v.ontwikkelweken?.[ow] || 0) > 0);
        });
    }

    // Extract names, remove duplicates and sort
    let vakken = [...new Set(filteredVakken.map(v => v.naam))].sort((a, b) => a.localeCompare(b, 'nl'));

    vakSelect.innerHTML = '<option value="alle">Alle vakken</option>' +
        vakken.map(v => `<option value="${v}">${v}</option>`).join('');

    // Restore selection if still valid
    if (vakken.includes(currentVakValue)) {
        vakSelect.value = currentVakValue;
    } else {
        vakSelect.value = 'alle';
    }
}
window.updateFilterVakken = updateFilterVakken;

function renderDashboardLessen() {
    // Update filter dropdowns & brush bar
    updateFilterLeerjaren();
    updateFilterKlassen();
    updateFilterVakken();
    updateAllBrushBars();

    // Sync onlyOpen button active state
    const onlyOpenBtn = document.getElementById('filter-only-open-btn');
    if (onlyOpenBtn) onlyOpenBtn.classList.toggle('active', !!dashboardState.onlyOpen);

    // Read filter values
    const selectedLeerjaar = document.getElementById('filter-leerjaar')?.value || 'alle';
    const selectedKlas = document.getElementById('filter-klas')?.value || 'alle';
    const selectedWeektype = document.getElementById('filter-weektype')?.value || 'alle';
    const selectedVak = document.getElementById('filter-vak')?.value || 'alle';

    // Store in dashboard state for use in row rendering
    dashboardState.selectedLeerjaar = selectedLeerjaar;
    dashboardState.selectedKlas = selectedKlas;
    dashboardState.selectedWeektype = selectedWeektype;
    dashboardState.selectedVak = selectedVak;

    const container = document.getElementById('dashboard-lessen-grid');

    if (state.leerjaren.length === 0) {
        container.innerHTML = '<p class="empty-state">Nog geen leerjaren aangemaakt</p>';
        return;
    }

    const isGodseye = selectedLeerjaar === 'alle';

    // Filter leerjaren and sort alphabetically
    const leerjarenToShow = selectedLeerjaar === 'alle'
        ? [...state.leerjaren].sort((a, b) => a.naam.localeCompare(b.naam, 'nl'))
        : state.leerjaren.filter(l => l.naam === selectedLeerjaar);

    const renderedSections = leerjarenToShow.map(leerjaar => {
        // Filter klassen if specific klas is selected
        let klassen = leerjaar.klassen || [];
        if (selectedKlas !== 'alle') {
            klassen = klassen.filter(k => k === selectedKlas);
        }
        if (klassen.length === 0) return '';

        const leerjaarVakken = state.vakken.filter(v => v.leerjaar === leerjaar.naam);

        // Calculate leerjaar percentage (UNFILTERED - always show total for the year)
        const allKlassen = leerjaar.klassen || [];
        const unfilteredStats = calculateUnfilteredLeerjaarProgress(leerjaar.naam, allKlassen, leerjaarVakken);
        const leerjaarPct = unfilteredStats.total > 0 ? Math.round((unfilteredStats.selected / unfilteredStats.total) * 100) : 0;

        // Calculate periode percentages (filtered)
        const periodePcts = [1, 2, 3, 4].map(p => {
            const stats = calculatePeriodeProgress(leerjaar.naam, klassen, leerjaarVakken, p);
            return stats.total > 0 ? Math.round((stats.selected / stats.total) * 100) : 0;
        });

        const klasRowsHtml = klassen.map(klas => {
            const klasStats = calculateKlasProgress(leerjaar.naam, klas, leerjaarVakken);
            const klasPct = klasStats.total > 0 ? Math.round((klasStats.selected / klasStats.total) * 100) : 0;
            return renderLessenKlasRow(klas, leerjaar.naam, klasPct);
        }).join('');

        // When onlyOpen filter is active and every class in this leerjaar is 100% done, skip empty section
        if (dashboardState.onlyOpen && !klasRowsHtml.trim()) {
            return '';
        }

        return `
            <div class="lessen-leerjaar-section ${isGodseye ? 'lessen-godseye' : ''}" data-leerjaar="${escapeHtml(leerjaar.naam)}">
                <div class="lessen-leerjaar-header">
                    <span class="lessen-leerjaar-naam">🎓 ${escapeHtml(leerjaar.naam)} <span class="lessen-progress-badge" style="margin-left: 0.5rem">${leerjaarPct}%</span></span>
                    <div class="lessen-klas-summary">
                        ${(leerjaar.klassen || []).map(klas => {
            const klasStats = calculateKlasProgress(leerjaar.naam, klas, leerjaarVakken);
            const klasPct = klasStats.total > 0 ? Math.round((klasStats.selected / klasStats.total) * 100) : 0;
            const hasGap = klasStats.total > klasStats.selected;
            const isFocused = selectedKlas === klas;
            return `<button type="button" class="lessen-klas-summary-item ${hasGap ? 'has-open' : 'all-done'} ${isFocused ? 'focused' : ''}" data-klas="${escapeHtml(klas)}" onclick="filterDashboardToKlas('${escapeHtml(leerjaar.naam).replace(/'/g, "\\'")}', '${escapeHtml(klas).replace(/'/g, "\\'")}')" title="Klik om te filteren op ${escapeHtml(klas)}">${escapeHtml(klas)} <span class="lessen-klas-summary-pct">${klasPct}%</span></button>`;
        }).join('')}
                    </div>
                </div>
                <div class="lessen-table">
                    <div class="lessen-table-header">
                        <div class="lessen-header-klas">Klas</div>
                        <div class="lessen-header-periode" data-periode-col="1">Periode 1 <span class="lessen-progress-small">${periodePcts[0]}%</span></div>
                        <div class="lessen-header-periode" data-periode-col="2">Periode 2 <span class="lessen-progress-small">${periodePcts[1]}%</span></div>
                        <div class="lessen-header-periode" data-periode-col="3">Periode 3 <span class="lessen-progress-small">${periodePcts[2]}%</span></div>
                        <div class="lessen-header-periode" data-periode-col="4">Periode 4 <span class="lessen-progress-small">${periodePcts[3]}%</span></div>
                    </div>
                    ${klasRowsHtml}
                </div>
            </div>
        `;
    }).join('');

    if (!renderedSections.trim() && dashboardState.onlyOpen) {
        container.innerHTML = '<p class="empty-state">🎉 Alle lessen in deze selectie zijn 100% verdeeld! Zet "Alleen openstaand" uit om alles te zien.</p>';
    } else {
        container.innerHTML = renderedSections;
    }

    // Update the overall progress bar & highlight
    updateOverallProgressBar();
    if (typeof applyDocentHighlightToDOM === 'function') applyDocentHighlightToDOM();
}

// Update the overall progress bar in dashboard header
function updateOverallProgressBar() {
    const progressBar = document.getElementById('dashboard-progress-bar');
    const progressText = document.getElementById('dashboard-progress-text');
    if (!progressBar || !progressText) return;

    const toewMap = getStateIndex().toewijzingByBlokjeId;
    let totalEenheden = 0;
    let selectedEenheden = 0;

    state.leerjaren.forEach(leerjaar => {
        const klassen = leerjaar.klassen || [];
        const vakken = state.vakken.filter(v => v.leerjaar === leerjaar.naam);

        klassen.forEach(klas => {
            vakken.forEach(vak => {
                for (let periode = 1; periode <= 4; periode++) {
                    const eenheden = vak.periodes?.[periode] || 0;
                    for (let i = 1; i <= eenheden; i++) {
                        totalEenheden++;
                        if (toewMap.has(`${vak.id}-${klas}-P${periode}-${i}`)) selectedEenheden++;
                    }
                    const ow1 = (periode - 1) * 2 + 1;
                    const ow2 = (periode - 1) * 2 + 2;
                    const ow1E = vak.ontwikkelweken?.[ow1] || 0;
                    for (let i = 1; i <= ow1E; i++) {
                        totalEenheden++;
                        if (toewMap.has(`${vak.id}-${klas}-OW${ow1}-${i}`)) selectedEenheden++;
                    }
                    const ow2E = vak.ontwikkelweken?.[ow2] || 0;
                    for (let i = 1; i <= ow2E; i++) {
                        totalEenheden++;
                        if (toewMap.has(`${vak.id}-${klas}-OW${ow2}-${i}`)) selectedEenheden++;
                    }
                }
            });
        });
    });

    const percentage = totalEenheden > 0 ? Math.round((selectedEenheden / totalEenheden) * 100) : 0;

    // Update bar width
    progressBar.style.width = Math.max(percentage, 5) + '%';

    // Update text
    progressText.textContent = `${percentage}% onderwijs verdeeld`;

    // Calculate color based on percentage (red -> orange -> yellow -> green)
    let color;
    if (percentage < 25) {
        // Red to orange
        const ratio = percentage / 25;
        color = `rgb(239, ${Math.round(68 + ratio * 90)}, 68)`;
    } else if (percentage < 50) {
        // Orange to yellow
        const ratio = (percentage - 25) / 25;
        color = `rgb(${Math.round(245 - ratio * 10)}, ${Math.round(158 + ratio * 75)}, ${Math.round(11 + ratio * 149)})`;
    } else if (percentage < 75) {
        // Yellow to light green
        const ratio = (percentage - 50) / 25;
        color = `rgb(${Math.round(235 - ratio * 135)}, ${Math.round(233 - ratio * 48)}, ${Math.round(160 - ratio * 31)})`;
    } else {
        // Light green to green
        const ratio = (percentage - 75) / 25;
        color = `rgb(${Math.round(100 - ratio * 84)}, ${Math.round(185 + ratio * 4)}, ${Math.round(129)})`;
    }
    progressBar.style.backgroundColor = color;
}

// Calculate progress for entire leerjaar (UNFILTERED - ignores weektype/vak filters)
function calculateUnfilteredLeerjaarProgress(leerjaarNaam, klassen, vakken) {
    const toewMap = getStateIndex().toewijzingByBlokjeId;
    let total = 0;
    let selected = 0;

    klassen.forEach(klas => {
        vakken.forEach(vak => {
            for (let periode = 1; periode <= 4; periode++) {
                const eenheden = vak.periodes?.[periode] || 0;
                for (let i = 1; i <= eenheden; i++) {
                    total++;
                    if (toewMap.has(`${vak.id}-${klas}-P${periode}-${i}`)) selected++;
                }
                const ow1 = (periode - 1) * 2 + 1;
                const ow2 = (periode - 1) * 2 + 2;
                const ow1E = vak.ontwikkelweken?.[ow1] || 0;
                for (let i = 1; i <= ow1E; i++) {
                    total++;
                    if (toewMap.has(`${vak.id}-${klas}-OW${ow1}-${i}`)) selected++;
                }
                const ow2E = vak.ontwikkelweken?.[ow2] || 0;
                for (let i = 1; i <= ow2E; i++) {
                    total++;
                    if (toewMap.has(`${vak.id}-${klas}-OW${ow2}-${i}`)) selected++;
                }
            }
        });
    });

    return { total, selected };
}

// Calculate progress for entire leerjaar (FILTERED)
function calculateLeerjaarProgress(leerjaarNaam, klassen, vakken) {
    const toewMap = getStateIndex().toewijzingByBlokjeId;
    let total = 0;
    let selected = 0;

    const selectedWeektype = dashboardState.selectedWeektype || 'alle';
    const selectedVak = dashboardState.selectedVak || 'alle';
    const incBasis = selectedWeektype === 'alle' || selectedWeektype === 'basis';
    const incOw = selectedWeektype === 'alle' || selectedWeektype === 'ow';

    klassen.forEach(klas => {
        vakken.forEach(vak => {
            if (selectedVak !== 'alle' && vak.naam !== selectedVak) return;

            for (let periode = 1; periode <= 4; periode++) {
                if (incBasis) {
                    const eenheden = vak.periodes?.[periode] || 0;
                    for (let i = 1; i <= eenheden; i++) {
                        total++;
                        if (toewMap.has(`${vak.id}-${klas}-P${periode}-${i}`)) selected++;
                    }
                }
                if (incOw) {
                    const ow1 = (periode - 1) * 2 + 1;
                    const ow2 = (periode - 1) * 2 + 2;
                    const ow1E = vak.ontwikkelweken?.[ow1] || 0;
                    for (let i = 1; i <= ow1E; i++) {
                        total++;
                        if (toewMap.has(`${vak.id}-${klas}-OW${ow1}-${i}`)) selected++;
                    }
                    const ow2E = vak.ontwikkelweken?.[ow2] || 0;
                    for (let i = 1; i <= ow2E; i++) {
                        total++;
                        if (toewMap.has(`${vak.id}-${klas}-OW${ow2}-${i}`)) selected++;
                    }
                }
            }
        });
    });

    return { total, selected };
}

// Calculate progress for a specific periode across all klassen
function calculatePeriodeProgress(leerjaarNaam, klassen, vakken, periode) {
    const toewMap = getStateIndex().toewijzingByBlokjeId;
    let total = 0;
    let selected = 0;

    const ow1 = (periode - 1) * 2 + 1;
    const ow2 = (periode - 1) * 2 + 2;

    const selectedWeektype = dashboardState.selectedWeektype || 'alle';
    const selectedVak = dashboardState.selectedVak || 'alle';
    const incBasis = selectedWeektype === 'alle' || selectedWeektype === 'basis';
    const incOw = selectedWeektype === 'alle' || selectedWeektype === 'ow';

    klassen.forEach(klas => {
        vakken.forEach(vak => {
            if (selectedVak !== 'alle' && vak.naam !== selectedVak) return;

            if (incBasis) {
                const eenheden = vak.periodes?.[periode] || 0;
                for (let i = 1; i <= eenheden; i++) {
                    total++;
                    if (toewMap.has(`${vak.id}-${klas}-P${periode}-${i}`)) selected++;
                }
            }
            if (incOw) {
                const ow1E = vak.ontwikkelweken?.[ow1] || 0;
                for (let i = 1; i <= ow1E; i++) {
                    total++;
                    if (toewMap.has(`${vak.id}-${klas}-OW${ow1}-${i}`)) selected++;
                }
                const ow2E = vak.ontwikkelweken?.[ow2] || 0;
                for (let i = 1; i <= ow2E; i++) {
                    total++;
                    if (toewMap.has(`${vak.id}-${klas}-OW${ow2}-${i}`)) selected++;
                }
            }
        });
    });

    return { total, selected };
}

// Calculate progress for a specific klas across all periodes
function calculateKlasProgress(leerjaarNaam, klas, vakken) {
    const toewMap = getStateIndex().toewijzingByBlokjeId;
    let total = 0;
    let selected = 0;

    const selectedWeektype = dashboardState.selectedWeektype || 'alle';
    const selectedVak = dashboardState.selectedVak || 'alle';
    const incBasis = selectedWeektype === 'alle' || selectedWeektype === 'basis';
    const incOw = selectedWeektype === 'alle' || selectedWeektype === 'ow';

    vakken.forEach(vak => {
        if (selectedVak !== 'alle' && vak.naam !== selectedVak) return;

        for (let periode = 1; periode <= 4; periode++) {
            if (incBasis) {
                const eenheden = vak.periodes?.[periode] || 0;
                for (let i = 1; i <= eenheden; i++) {
                    total++;
                    if (toewMap.has(`${vak.id}-${klas}-P${periode}-${i}`)) selected++;
                }
            }
            if (incOw) {
                const ow1 = (periode - 1) * 2 + 1;
                const ow2 = (periode - 1) * 2 + 2;
                const ow1E = vak.ontwikkelweken?.[ow1] || 0;
                for (let i = 1; i <= ow1E; i++) {
                    total++;
                    if (toewMap.has(`${vak.id}-${klas}-OW${ow1}-${i}`)) selected++;
                }
                const ow2E = vak.ontwikkelweken?.[ow2] || 0;
                for (let i = 1; i <= ow2E; i++) {
                    total++;
                    if (toewMap.has(`${vak.id}-${klas}-OW${ow2}-${i}`)) selected++;
                }
            }
        }
    });

    return { total, selected };
}

// Shared helper to render a single interactive vak row in Dashboard -> Lessen (used by full render & surgical patch)
function renderDashboardVakRowHtml(vak, klas, periodeKey) {
    const isOW = periodeKey.startsWith('OW');
    const info = getLessonAssignments(vak.id, klas, periodeKey);
    const docentById = getStateIndex().docentById;

    const blokjes = info.units.map(u => {
        const docent = u.docentId ? docentById.get(u.docentId) : null;
        const docentAfkorting = docent ? docent.naam.substring(0, 3).toLowerCase() : '+';
        const docentNaam = docent ? `${docent.naam} — klik = wijzigen • Alt+klik = Urenbonnetje` : 'Openstaand — klik om te koppelen';
        return renderEenheidBlokje(vak.kleur, !!docent, docentAfkorting, docentNaam, isOW, vak.id, klas, periodeKey, u.num, u.docentId || '');
    });

    const openClass = info.openCount > 0 ? 'has-open' : 'all-done';
    const splitHint = vak.splitsbaar !== false ? '✂️' : '🔒';
    const rowTitle = `${vak.naam} (${klas} ${periodeKey}) — ${info.assignedCount}/${info.total} verdeeld ${splitHint} — Klik om te koppelen`;

    return `
        <div class="lessen-vak-row clickable ${openClass}"
             data-vak-id="${vak.id}"
             data-klas="${escapeHtml(klas)}"
             data-periode="${periodeKey}"
             title="${escapeHtml(rowTitle)}"
             onclick="handleLessonQuickClick(event, this)">
            <span class="lessen-vak-titel" style="border-left: 3px solid ${vak.kleur}">${escapeHtml(vak.naam)}</span>
            <div class="lessen-eenheden">${blokjes.join('')}</div>
        </div>
    `;
}

function calcKlasRowTypePct(klas, leerjaarVakken, rowType) {
    const toewMap = getStateIndex().toewijzingByBlokjeId;
    let total = 0, selected = 0;
    for (let periode = 1; periode <= 4; periode++) {
        const owNum = rowType === 'ow1' ? (periode - 1) * 2 + 1 : (periode - 1) * 2 + 2;
        for (let vi = 0; vi < leerjaarVakken.length; vi++) {
            const vak = leerjaarVakken[vi];
            if (rowType === 'basis') {
                const c = vak.periodes?.[periode] || 0;
                for (let i = 1; i <= c; i++) {
                    total++;
                    if (toewMap.has(`${vak.id}-${klas}-P${periode}-${i}`)) selected++;
                }
            } else {
                const c = vak.ontwikkelweken?.[owNum] || 0;
                for (let i = 1; i <= c; i++) {
                    total++;
                    if (toewMap.has(`${vak.id}-${klas}-OW${owNum}-${i}`)) selected++;
                }
            }
        }
    }
    return total > 0 ? Math.round((selected / total) * 100) : 0;
}

// Make renderDashboardLessen globally available for HTML onchange
window.renderDashboardLessen = renderDashboardLessen;

function renderLessenKlasRow(klas, leerjaarNaam, klasPct) {
    // Get vak filter from dashboard state
    const selectedVak = dashboardState.selectedVak || 'alle';

    // Helper: get max units per week for a vak (highest value in any period)
    const getMaxUnitsPerWeek = (vak) => {
        let max = 0;
        if (vak.type !== 'ontwikkelweken' && vak.periodes) {
            for (let p = 1; p <= 4; p++) max = Math.max(max, vak.periodes[p] || 0);
        } else if (vak.type === 'ontwikkelweken' && vak.ontwikkelweken) {
            for (let ow = 1; ow <= 8; ow++) max = Math.max(max, vak.ontwikkelweken[ow] || 0);
        }
        return max;
    };

    // Get vakken for this leerjaar, sorted by most units first, then alphabetically (same as lessenbeheer)
    let leerjaarVakken = state.vakken
        .filter(v => v.leerjaar === leerjaarNaam)
        .sort((a, b) => {
            const unitsA = getMaxUnitsPerWeek(a);
            const unitsB = getMaxUnitsPerWeek(b);
            if (unitsB !== unitsA) return unitsB - unitsA;
            return (a.naam || '').localeCompare(b.naam || '', 'nl');
        });

    // Apply vak filter
    if (selectedVak !== 'alle') {
        leerjaarVakken = leerjaarVakken.filter(v => v.naam === selectedVak);
    }

    // Get weektype filter from dashboard state
    const selectedWeektype = dashboardState.selectedWeektype || 'alle';
    const showBasis = selectedWeektype === 'alle' || selectedWeektype === 'basis';
    const showOW = selectedWeektype === 'alle' || selectedWeektype === 'ow';

    const onlyOpen = !!dashboardState.onlyOpen;

    // Helper to build interactive cell content for a specific type and period
    function buildPeriodeCell(type, periode) {
        const ow1 = (periode - 1) * 2 + 1;
        const ow2 = (periode - 1) * 2 + 2;
        const periodeKey = type === 'basis' ? `P${periode}` : (type === 'ow1' ? `OW${ow1}` : `OW${ow2}`);
        const isOW = type !== 'basis';

        const rows = leerjaarVakken.map(vak => {
            const count = isOW
                ? (vak.ontwikkelweken?.[type === 'ow1' ? ow1 : ow2] || 0)
                : (vak.periodes?.[periode] || 0);
            if (count === 0) return '';

            if (onlyOpen) {
                const info = getLessonAssignments(vak.id, klas, periodeKey);
                if (info.openCount === 0) return '';
            }

            return renderDashboardVakRowHtml(vak, klas, periodeKey);
        }).filter(row => row !== '').join('');

        return {
            html: rows || '<span class="lessen-empty">-</span>',
            hasRows: rows.length > 0
        };
    }

    // Build separate rows for basis, OW1, OW2
    const basisCells = showBasis ? [1, 2, 3, 4].map(p => buildPeriodeCell('basis', p)) : [];
    const ow1Cells = showOW ? [1, 2, 3, 4].map(p => buildPeriodeCell('ow1', p)) : [];
    const ow2Cells = showOW ? [1, 2, 3, 4].map(p => buildPeriodeCell('ow2', p)) : [];

    const basisRowCells = basisCells.map(c => `<div class="lessen-periode-cell">${c.html}</div>`).join('');
    const ow1RowCells = ow1Cells.map(c => `<div class="lessen-periode-cell">${c.html}</div>`).join('');
    const ow2RowCells = ow2Cells.map(c => `<div class="lessen-periode-cell">${c.html}</div>`).join('');

    // Check if rows have content (respecting onlyOpen filter)
    const hasBasis = showBasis && basisCells.some(c => c.hasRows);
    const hasOW1 = showOW && ow1Cells.some(c => c.hasRows);
    const hasOW2 = showOW && ow2Cells.some(c => c.hasRows);

    if (onlyOpen && !hasBasis && !hasOW1 && !hasOW2) {
        return '';
    }

    const basisPct = hasBasis ? calcKlasRowTypePct(klas, leerjaarVakken, 'basis') : 0;
    const ow1Pct = hasOW1 ? calcKlasRowTypePct(klas, leerjaarVakken, 'ow1') : 0;
    const ow2Pct = hasOW2 ? calcKlasRowTypePct(klas, leerjaarVakken, 'ow2') : 0;

    return `
        <div class="lessen-klas-group" data-klas="${escapeHtml(klas)}">
            ${hasBasis ? `
            <div class="lessen-klas-row lessen-klas-row-basis" data-row-type="basis">
                <div class="lessen-klas-naam">
                    ${klas}
                    <span class="lessen-row-type lessen-row-type-basis">BASIS</span>
                    <span class="lessen-klas-progress">${basisPct}%</span>
                </div>
                ${basisRowCells}
            </div>
            ` : ''}
            ${hasOW1 ? `
            <div class="lessen-klas-row lessen-klas-row-ow" data-row-type="ow1">
                <div class="lessen-klas-naam lessen-klas-naam-sub">
                    ${klas}
                    <span class="lessen-row-type lessen-row-type-ow">OW1</span>
                    <span class="lessen-klas-progress">${ow1Pct}%</span>
                </div>
                ${ow1RowCells}
            </div>
            ` : ''}
            ${hasOW2 ? `
            <div class="lessen-klas-row lessen-klas-row-ow" data-row-type="ow2">
                <div class="lessen-klas-naam lessen-klas-naam-sub">
                    ${klas}
                    <span class="lessen-row-type lessen-row-type-ow">OW2</span>
                    <span class="lessen-klas-progress">${ow2Pct}%</span>
                </div>
                ${ow2RowCells}
            </div>
            ` : ''}
        </div>
    `;
}

function renderEenheidBlokje(kleur, isGeselecteerd, afkorting, hoverText, isOW, vakId = '', klas = '', periodeKey = '', unitNum = 0, docentId = '') {
    const style = isGeselecteerd
        ? `background: ${kleur}; border-color: ${kleur};`
        : `background: rgba(245, 158, 11, 0.12); border-color: ${kleur};`;

    return `
        <div class="lessen-eenheid ${isGeselecteerd ? 'geselecteerd' : 'beschikbaar'}" 
             style="${style}"
             data-vak-id="${vakId}"
             data-klas="${escapeHtml(klas)}"
             data-periode="${periodeKey}"
             data-unit-num="${unitNum}"
             data-docent-id="${docentId}"
             onclick="handleUnitQuickClick(event, this)"
             title="${escapeHtml(hoverText)}">${escapeHtml(afkorting)}</div>
    `;
}

function fadeColor(hexColor, intensity) {
    // Convert hex to RGB and fade towards white
    const r = parseInt(hexColor.slice(1, 3), 16);
    const g = parseInt(hexColor.slice(3, 5), 16);
    const b = parseInt(hexColor.slice(5, 7), 16);

    // Blend with white (255) based on intensity
    const newR = Math.round(r + (255 - r) * (1 - intensity));
    const newG = Math.round(g + (255 - g) * (1 - intensity));
    const newB = Math.round(b + (255 - b) * (1 - intensity));

    return `rgb(${newR}, ${newG}, ${newB})`;
}

// ============================================
// NIVEAU 2: TAKEN OVERVIEW
// ============================================

function renderDashboardTaken() {
    const container = document.getElementById('dashboard-taken-grid');

    if (state.taken.length === 0) {
        container.innerHTML = '<p class="empty-state">Nog geen taken aangemaakt</p>';
        return;
    }

    // Separate tasks into categories
    const overbezet = [];
    const onverdeeld = [];
    const verdeeld = [];

    state.taken.forEach(taak => {
        const isVoorIedereen = taak.voorIedereen;
        let docentenDieTaakHebben = [];

        if (isVoorIedereen) {
            docentenDieTaakHebben = state.docenten.map(d => d.naam);
        } else {
            docentenDieTaakHebben = state.docentTaken
                .filter(dt => dt.taakId === taak.id)
                .map(dt => {
                    const docent = state.docenten.find(d => d.id === dt.docentId);
                    return docent ? docent.naam : 'Onbekend';
                });
        }

        const taakInfo = {
            ...taak,
            docentenNamen: docentenDieTaakHebben,
            isVoorIedereen,
            isGeselecteerd: docentenDieTaakHebben.length > 0 || isVoorIedereen,
            isMaxOverschreden: taak.maxDocenten && docentenDieTaakHebben.length > taak.maxDocenten,
            isExactVerkeerd: taak.exactDocenten && docentenDieTaakHebben.length !== taak.exactDocenten && docentenDieTaakHebben.length > 0
        };

        // Categorize: verkeerd bezet (over/under but not empty), then onverdeeld, then verdeeld
        if (taakInfo.isMaxOverschreden || taakInfo.isExactVerkeerd) {
            overbezet.push(taakInfo);
        } else if (taakInfo.isGeselecteerd) {
            verdeeld.push(taakInfo);
        } else {
            onverdeeld.push(taakInfo);
        }
    });

    // Sort all arrays alphabetically
    overbezet.sort((a, b) => a.naam.localeCompare(b.naam, 'nl'));
    onverdeeld.sort((a, b) => a.naam.localeCompare(b.naam, 'nl'));
    verdeeld.sort((a, b) => a.naam.localeCompare(b.naam, 'nl'));

    // Render task row
    const renderTaakRow = (taak) => {
        const docentBlokjes = taak.docentenNamen.map(naam => {
            const afkorting = naam.substring(0, 3).toLowerCase();
            const overschredenClass = taak.isMaxOverschreden ? 'overschreden' : '';
            return `<span class="taken-docent-blokje ${overschredenClass}" title="${escapeHtml(naam)}">${afkorting}</span>`;
        }).join('');

        let badges = '';
        if (taak.isVoorIedereen) {
            badges += '<span class="taken-badge taken-badge-iedereen">👥</span>';
        }
        if (taak.isMaxOverschreden) {
            const overschrijding = taak.docentenNamen.length - taak.maxDocenten;
            const teamlidText = overschrijding === 1 ? 'teamlid' : 'teamleden';
            badges += ` <span class="max-overschreden">⚠️ (${overschrijding} ${teamlidText} te veel)</span>`;
        }
        if (taak.isExactVerkeerd) {
            const verschil = taak.docentenNamen.length - taak.exactDocenten;
            const tekort = Math.abs(verschil);
            const teamlidText = tekort === 1 ? 'teamlid' : 'teamleden';
            const waarschuwing = verschil > 0 ? `${tekort} ${teamlidText} te veel` : `${tekort} ${teamlidText} te weinig`;
            badges += ` <span class="max-overschreden">⚠️ (${waarschuwing})</span>`;
        }

        const totaalUren = Object.values(taak.urenPerPeriode).reduce((a, b) => a + b, 0);
        const constraintClass = (taak.isMaxOverschreden || taak.isExactVerkeerd) ? 'max-overschreden' : '';

        // Determine constraint text
        let constraintText = '-';
        if (taak.isVoorIedereen) {
            constraintText = 'iedereen';
        } else if (taak.exactDocenten) {
            constraintText = `exact ${taak.exactDocenten}`;
        } else if (taak.maxDocenten) {
            constraintText = `max ${taak.maxDocenten}`;
        }

        const clickAttr = !taak.isVoorIedereen
            ? `onclick="openTaskQuickAssign('${taak.id}', this, event)"`
            : '';
        const clickableCls = !taak.isVoorIedereen ? 'clickable' : '';
        const rowTitle = taak.isVoorIedereen
            ? 'Taak geldt automatisch voor alle teamleden'
            : 'Klik om teamleden aan deze taak te koppelen';

        return `
            <div class="taken-compact-row ${taak.isGeselecteerd ? 'verdeeld' : 'onverdeeld'} ${clickableCls}"
                 ${clickAttr}
                 title="${rowTitle}">
                <div class="taken-compact-naam" title="${escapeHtml(taak.naam)}">
                    <span class="taken-kleur-dot" style="background: ${taak.kleur || '#6366f1'}"></span>
                    ${escapeHtml(taak.naam)}
                    ${badges}
                </div>
                <div class="taken-compact-uren" title="${totaalUren.toFixed(1)} uur per teamlid">
                    ${totaalUren.toFixed(1)}u
                </div>
                <div class="taken-compact-max ${constraintClass}">
                    ${constraintText}
                </div>
                <div class="taken-compact-docenten">
                    ${docentBlokjes || '<span class="taken-geen-docent">+ Koppel</span>'}
                </div>
            </div>
        `;
    };

    // Build sections
    let html = '';

    // Onverdeeld section (tasks not yet assigned)
    if (onverdeeld.length > 0) {
        html += `
            <div class="taken-section taken-section-onverdeeld">
                <div class="taken-section-header">
                    <span class="taken-section-title">Nog te verdelen taken</span>
                    <span class="taken-section-count">${onverdeeld.length}</span>
                </div>
                <div class="taken-compact-header">
                    <div class="taken-compact-naam-header">Taak</div>
                    <div class="taken-compact-uren-header">Uren p.t.</div>
                    <div class="taken-compact-max-header">Aantal</div>
                    <div class="taken-compact-docenten-header">Teamleden</div>
                </div>
                ${onverdeeld.map(renderTaakRow).join('')}
            </div>
        `;
    }

    // Overbezet section (tasks with too many docenten)
    if (overbezet.length > 0) {
        html += `
            <div class="taken-section taken-section-overbezet">
                <div class="taken-section-header">
                    <span class="taken-section-title">Onder- of overbezette taken</span>
                    <span class="taken-section-count">${overbezet.length}</span>
                </div>
                <div class="taken-compact-header">
                    <div class="taken-compact-naam-header">Taak</div>
                    <div class="taken-compact-uren-header">Uren p.t.</div>
                    <div class="taken-compact-max-header">Aantal</div>
                    <div class="taken-compact-docenten-header">Teamleden</div>
                </div>
                ${overbezet.map(renderTaakRow).join('')}
            </div>
        `;
    }

    // Verdeeld section
    if (verdeeld.length > 0) {
        html += `
            <div class="taken-section taken-section-verdeeld">
                <div class="taken-section-header">
                    <span class="taken-section-title">Verdeelde taken</span>
                    <span class="taken-section-count">${verdeeld.length}</span>
                </div>
                <div class="taken-compact-header">
                    <div class="taken-compact-naam-header">Taak</div>
                    <div class="taken-compact-uren-header">Uren p.t.</div>
                    <div class="taken-compact-max-header">Aantal</div>
                    <div class="taken-compact-docenten-header">Teamleden</div>
                </div>
                ${verdeeld.map(renderTaakRow).join('')}
            </div>
        `;
    }

    if (html === '') {
        html = '<p class="empty-state">Geen taken om weer te geven</p>';
    }

    container.innerHTML = html;

    // Update the taken progress bar
    updateTakenProgressBar();
}

// Update the taken progress bar in dashboard header
function updateTakenProgressBar() {
    const progressBar = document.getElementById('dashboard-taken-progress-bar');
    const progressText = document.getElementById('dashboard-taken-progress-text');
    if (!progressBar || !progressText) return;

    // Calculate total hours and assigned hours
    let totalUren = 0;
    let verdeeldUren = 0;

    state.taken.forEach(taak => {
        const taakUren = Object.values(taak.urenPerPeriode).reduce((a, b) => a + b, 0);
        totalUren += taakUren;

        // Check if task is properly assigned (not overbezet)
        const isVoorIedereen = taak.voorIedereen;
        const aantalDocenten = isVoorIedereen
            ? state.docenten.length
            : state.docentTaken.filter(dt => dt.taakId === taak.id).length;

        // Task is only "verdeeld" if it has docenten AND is properly staffed
        const heeftDocenten = aantalDocenten > 0;
        const isOverbezet = taak.maxDocenten && aantalDocenten > taak.maxDocenten;
        const isExactVerkeerd = taak.exactDocenten && aantalDocenten !== taak.exactDocenten;

        // Only count as verdeeld if assigned, NOT overbezet, and NOT exact verkeerd
        if (heeftDocenten && !isOverbezet && !isExactVerkeerd) {
            verdeeldUren += taakUren;
        }
    });

    const percentage = totalUren > 0 ? Math.round((verdeeldUren / totalUren) * 100) : 0;

    // Update bar width
    progressBar.style.width = Math.max(percentage, 5) + '%';

    // Update text
    progressText.textContent = `${percentage}% taken verdeeld`;

    // Calculate color based on percentage (red -> orange -> yellow -> green)
    let color;
    if (percentage < 25) {
        const ratio = percentage / 25;
        color = `rgb(239, ${Math.round(68 + ratio * 90)}, 68)`;
    } else if (percentage < 50) {
        const ratio = (percentage - 25) / 25;
        color = `rgb(${Math.round(245 - ratio * 10)}, ${Math.round(158 + ratio * 75)}, ${Math.round(11 + ratio * 149)})`;
    } else if (percentage < 75) {
        const ratio = (percentage - 50) / 25;
        color = `rgb(${Math.round(235 - ratio * 135)}, ${Math.round(233 - ratio * 48)}, ${Math.round(160 - ratio * 31)})`;
    } else {
        const ratio = (percentage - 75) / 25;
        color = `rgb(${Math.round(100 - ratio * 84)}, ${Math.round(185 + ratio * 4)}, ${Math.round(129)})`;
    }
    progressBar.style.backgroundColor = color;
}

// ============================================
// EXPORT
// ============================================

function initExport() {
    // Note: btn-export, btn-save, btn-reset may no longer exist (moved to Admin panel)
    // Using optional chaining to prevent errors
    document.getElementById('btn-export')?.addEventListener('click', exportData);
    document.getElementById('btn-save')?.addEventListener('click', () => {
        saveToLocalStorage();
        alert('Data opgeslagen!');
    });
    document.getElementById('btn-reset')?.addEventListener('click', () => {
        if (confirm('⚠️ WAARSCHUWING: Alle gegevens worden gewist!\n\nDit verwijdert alle leerjaren, vakken, docenten en toewijzingen.\n\nWeet je het zeker?')) {
            localStorage.removeItem('werkverdelingsapp-state');
            alert('Alle data is gewist. De pagina wordt nu herladen.');
            location.reload();
        }
    });
}

function exportData() {
    const allBlokjes = generateAllBlokjes();
    let output = '# Werkverdeling Overzicht\n\n';
    output += `Gegenereerd op: ${new Date().toLocaleString('nl-NL')}\n\n`;

    // Stats
    const totalBlokjes = allBlokjes.length;
    const verdeeldBlokjes = new Set(state.toewijzingen.map(t => t.blokjeId)).size;
    output += `## Statistieken\n`;
    output += `- Totaal blokjes: ${totalBlokjes}\n`;
    output += `- Verdeeld: ${verdeeldBlokjes}\n`;
    output += `- Resterend: ${totalBlokjes - verdeeldBlokjes}\n\n`;

    // Per docent
    output += `## Per Docent\n\n`;

    state.docenten.forEach(docent => {
        output += `### ${docent.naam}\n\n`;

        [1, 2, 3, 4].forEach(periode => {
            const periodeBlokjes = state.toewijzingen
                .filter(t => t.docentId === docent.id && t.periode === periode)
                .map(t => allBlokjes.find(b => b.id === t.blokjeId))
                .filter(b => b);

            output += `**Periode ${periode}:** ${periodeBlokjes.length} blokjes\n`;
            periodeBlokjes.forEach(b => {
                output += `- ${b.vakNaam} (${b.klas})\n`;
            });
            output += '\n';
        });
    });

    // Download
    const blob = new Blob([output], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'werkverdeling.md';
    a.click();
    URL.revokeObjectURL(url);
}

// ============================================
// UTILITIES
// ============================================

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

function getContrastColor(hexColor) {
    // Convert hex to RGB
    const r = parseInt(hexColor.slice(1, 3), 16);
    const g = parseInt(hexColor.slice(3, 5), 16);
    const b = parseInt(hexColor.slice(5, 7), 16);

    // Calculate luminance
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

    return luminance > 0.5 ? '#000000' : '#ffffff';
}

function getClassTintedColor(baseColor, classIndex, totalClasses) {
    // Convert hex to RGB
    const r = parseInt(baseColor.slice(1, 3), 16);
    const g = parseInt(baseColor.slice(3, 5), 16);
    const b = parseInt(baseColor.slice(5, 7), 16);

    // Calculate tint factor (0 for first class, increases for subsequent classes)
    // Max lightening is 40% to keep colors recognizable
    const maxLightening = 0.4;
    const tintFactor = totalClasses > 1 ? (classIndex / (totalClasses - 1)) * maxLightening : 0;

    // Lighten color by blending with white
    const newR = Math.round(r + (255 - r) * tintFactor);
    const newG = Math.round(g + (255 - g) * tintFactor);
    const newB = Math.round(b + (255 - b) * tintFactor);

    // Convert back to hex
    return '#' + [newR, newG, newB].map(c => c.toString(16).padStart(2, '0')).join('');
}

// ============================================
// INITIALIZATION
// ============================================

document.addEventListener('DOMContentLoaded', () => {
    loadFromLocalStorage();

    initNavigation();
    initLeerjaarForm();
    initBasisweken();
    initCurriculumForm();
    initDocentenForm();
    initKlassenView();
    initTakenView();
    initVerdelingView();
    initExport();
    setupTakenbeheer();
    initEditVakForm();
    initEditTaakForm();
    initQuickAssignGlobalListeners();

    // Initial renders
    renderLeerjarenLijst();
    renderVakkenLijst();
    renderDocentenLijst();
    renderTakenLijst();
    renderTakenSelectie();
    updateDocentSelector();
    updateLeerjaarSelector();
    // Note: Save states are rendered after Firebase auth in the login callback

    // Initialize Firebase Authentication
    initFirebaseAuth();

    console.log('Werkverdelingsapp initialized!');
});

// Make functions globally available
window.deleteVak = deleteVak;
window.deleteDocent = deleteDocent;
window.deleteLeerjaar = deleteLeerjaar;
window.deleteTaak = deleteTaak;
window.editVak = editVak;
window.closeEditVakModal = closeEditVakModal;
window.saveEditVak = saveEditVak;
window.editTaak = editTaak;
window.closeEditTaakModal = closeEditTaakModal;
window.saveEditTaak = saveEditTaak;
window.editDocent = editDocent;
window.closeEditDocentModal = closeEditDocentModal;
window.saveEditDocent = saveEditDocent;
window.editLeerjaar = editLeerjaar;
window.closeEditLeerjaarModal = closeEditLeerjaarModal;
window.saveEditLeerjaar = saveEditLeerjaar;
window.addKlasToLeerjaar = addKlasToLeerjaar;
window.removeKlasFromLeerjaar = removeKlasFromLeerjaar;

// Admin panel functions
window.saveNamedState = saveNamedState;
window.loadNamedState = loadNamedState;
window.deleteNamedState = deleteNamedState;
window.exportToFile = exportToFile;
window.importFromFile = importFromFile;
window.resetAllData = resetAllData;
window.exportPviToExcel = exportPviToExcel;

// Authentication functions
window.handleLogin = handleLogin;
window.handleLogout = handleLogout;
window.showForgotPassword = showForgotPassword;
window.closeForgotPasswordModal = closeForgotPasswordModal;
window.handleForgotPassword = handleForgotPassword;

// Firestore save state functions
window.createSaveStateFirestore = createSaveStateFirestore;
window.loadSaveStateFirestore = loadSaveStateFirestore;
window.deleteSaveStateFirestore = deleteSaveStateFirestore;
window.smartSaveState = smartSaveState;

// User management functions
window.createNewUser = createNewUser;
window.editUser = editUser;
window.closeEditUserModal = closeEditUserModal;
window.saveEditUser = saveEditUser;
window.deleteUser = deleteUser;

// Password visibility toggle
function togglePasswordVisibility() {
    const passwordInput = document.getElementById('new-user-password');
    const toggleBtn = document.querySelector('.password-toggle');
    if (passwordInput.type === 'password') {
        passwordInput.type = 'text';
        toggleBtn.textContent = '🙈';
    } else {
        passwordInput.type = 'password';
        toggleBtn.textContent = '👁️';
    }
}
window.togglePasswordVisibility = togglePasswordVisibility;

// Admin functions
window.switchActiveTeam = switchActiveTeam;
window.createNewTeam = createNewTeam;
window.deleteTeam = deleteTeam;
window.editTeamSettings = editTeamSettings;
window.duplicateTeam = duplicateTeam;

// Schooljaren functions
window.createSchooljaar = createSchooljaar;
window.editSchooljaar = editSchooljaar;
window.deleteSchooljaar = deleteSchooljaar;
window.closeEditSchooljaarModal = closeEditSchooljaarModal;
window.saveEditSchooljaar = saveEditSchooljaar;

// Team modal functions
window.closeEditTeamModal = closeEditTeamModal;
window.saveEditTeam = saveEditTeam;
window.closeDuplicateTeamModal = closeDuplicateTeamModal;
window.executeDuplicateTeam = executeDuplicateTeam;
