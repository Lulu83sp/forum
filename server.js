const express = require('express');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const https = require('https');
const http = require('http');
const { Server } = require('socket.io');
const multer = require('multer');
const crypto = require('crypto');

const app = express();
const PORT = 443;
const FILE_PATH = path.join(__dirname, 'donnees.json');
const SERVER_STATUS_PATH = path.join(__dirname, 'server.json');
const GAMEMONITORING_ID = '11810922';

const ROLES_STAFF = [
    'fondateur', 'co-fondateur', 'co fondateur',
    'support', 'test support',
    'modérateur', 'moderateur', 'test modérateur', 'test moderateur',
    'administrateur', 'admin', 'test admin', 'test administrateur',
    'gérant staff', 'gerant staff', 'gérant', 'gerant', 'staff'
];

const DUREE_VIP_MS = 30 * 24 * 60 * 60 * 1000;

app.use(cors());
app.use(express.json());

// Configuration multer pour l'upload de fichiers
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const uploadDir = path.join(__dirname, 'uploads');
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }
        cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
        const uniqueName = crypto.randomBytes(16).toString('hex') + path.extname(file.originalname);
        cb(null, uniqueName);
    }
});

const upload = multer({
    storage: storage,
    limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
    fileFilter: (req, file, cb) => {
        const allowedTypes = /jpeg|jpg|png|gif|webp|mp4|webm|ogg/;
        const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
        const mimetype = allowedTypes.test(file.mimetype);
        
        if (extname && mimetype) {
            cb(null, true);
        } else {
            cb(new Error('Type de fichier non supporté'));
        }
    }
});

let io = null;
const utilisateursEnLigne = new Map();

let cache = {
    utilisateurs: {}, annonces: [], annoncesEntreprise: [], discussions: [], discussionsRP: [],
    candidatures: [], factions: [], tickets: [], bannis: [], notifications: {},
    avertissements: {},
    warns: {},
    boutique: { points: {}, achats: [], derniersVotes: {}, commandes: [] },
    staff: { messages: [], sanctions: [] }, vehicules: [],
    messagesPrives: { conversations: [], messages: [] }
};
const enTrainDEcrire = new Map();

if (fs.existsSync(FILE_PATH)) {
    try {
        const fileContent = fs.readFileSync(FILE_PATH, 'utf8').trim();
        if (fileContent) {
            cache = JSON.parse(fileContent);
            if (!cache.notifications) cache.notifications = {};
            if (!cache.avertissements) cache.avertissements = {};
            if (!cache.warns) cache.warns = {};
            if (!cache.tickets) cache.tickets = [];
            if (!cache.annoncesEntreprise) cache.annoncesEntreprise = [];
            if (!cache.discussionsRP) cache.discussionsRP = [];
            if (!cache.boutique) cache.boutique = { points: {}, achats: [], derniersVotes: {}, commandes: [] };
            if (!cache.boutique.points) cache.boutique.points = {};
            if (!cache.boutique.achats) cache.boutique.achats = [];
            if (!cache.boutique.derniersVotes) cache.boutique.derniersVotes = {};
            if (!cache.boutique.commandes) cache.boutique.commandes = [];
            if (!cache.staff) cache.staff = { messages: [], sanctions: [] };
            if (!cache.staff.messages) cache.staff.messages = [];
            if (!cache.staff.sanctions) cache.staff.sanctions = [];
            if (!cache.vehicules) cache.vehicules = [];
            if (!cache.messagesPrives) cache.messagesPrives = { conversations: [], messages: [] };
            if (!cache.messagesPrives.conversations) cache.messagesPrives.conversations = [];
            if (!cache.messagesPrives.messages) cache.messagesPrives.messages = [];
            console.log("[Système] Données chargées avec succès depuis donnees.json");
            verifierExpirationsVip();
        }
    } catch (e) {
        console.error("Erreur de lecture du fichier JSON, réinitialisation...", e);
    }
}

const sauver = () => {
    try {
        fs.writeFileSync(FILE_PATH, JSON.stringify(cache, null, 2), 'utf8');
    } catch (e) {
        console.error("Erreur lors de l'écriture dans donnees.json :", e);
    }
};

const estRoleStaff = (role) => ROLES_STAFF.includes(String(role || '').toLowerCase());

const ROLES_HAUTE_ADMIN = [
    'fondateur', 'co-fondateur', 'co fondateur',
    'gérant staff', 'gerant staff', 'gérant', 'gerant',
    'administrateur', 'admin'
];

const estHauteAdmin = (role) => ROLES_HAUTE_ADMIN.includes(String(role || '').toLowerCase());

function trouverUtilisateurParPseudo(pseudo) {
    const cible = String(pseudo || '').trim().toLowerCase();
    if (!cible) return null;
    if (cache.utilisateurs[cible]) return { cle: cible, user: cache.utilisateurs[cible] };
    for (const [cle, user] of Object.entries(cache.utilisateurs || {})) {
        if (String(user.pseudo || '').toLowerCase() === cible) return { cle, user };
    }
    return null;
}

function trouverUtilisateurParCle(cle) {
    if (cache.utilisateurs[cle]) return { cle, user: cache.utilisateurs[cle] };
    return trouverUtilisateurParPseudo(cle);
}

function verifierExpirationsVip() {
    const maintenant = Date.now();
    let modifie = false;
    Object.keys(cache.utilisateurs || {}).forEach((cle) => {
        const u = cache.utilisateurs[cle];
        if (!u?.vip || !u.vipExpiration) return;
        if (new Date(u.vipExpiration).getTime() > maintenant) return;
        const ancienVip = u.vip;
        delete u.vip;
        delete u.vipExpiration;
        if (!cache.notifications[cle]) cache.notifications[cle] = [];
        cache.notifications[cle].unshift({
            id: genererId(),
            type: 'vip_expire',
            message: `Ton grade boutique « ${ancienVip} » a expiré (durée : 1 mois).`,
            lu: false,
            date: new Date().toISOString()
        });
        modifie = true;
    });
    if (modifie) sauver();
}

const obtenirListePresence = () =>
    [...new Set([...utilisateursEnLigne.values()].filter(Boolean))];

const diffuserPresence = () => {
    if (io) io.emit('presence-mise-a-jour', obtenirListePresence());
};

function fetchJson(url, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
        const protocole = url.startsWith('https') ? https : http;
        const req = protocole.get(url, { headers: { 'Accept': 'application/json' } }, (res) => {
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => {
                try { resolve(JSON.parse(data)); }
                catch (e) { reject(e); }
            });
        });
        req.on('error', reject);
        req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('timeout')); });
    });
}

async function obtenirStatutGamemonitoring() {
    try {
        const data = await fetchJson(`https://api.gamemonitoring.net/servers/${GAMEMONITORING_ID}`);
        const srv = data.response || data.server || data;
        const enLigne = srv.status === 'on' || srv.online === true || srv.status === 1;
        const joueurs = (srv.players || []).map(p => ({
            name: p.name || p.nick || 'Joueur',
            score: p.score || 0,
            duration: p.time || p.duration || 0
        }));
        return {
            online: enLigne,
            name: srv.name || srv.hostname || "Côte d'Azur RolePlay",
            map: srv.map || srv.gametype || '—',
            players: joueurs,
            numplayers: srv.numplayers ?? srv.players?.length ?? joueurs.length,
            maxplayers: srv.maxplayers ?? srv.max_players ?? '?',
            ping: srv.ping ?? null,
            source: 'gamemonitoring'
        };
    } catch (e) {
        console.error('[Statut] Gamemonitoring indisponible :', e.message);
        return null;
    }
}

// ========== FONCTIONS UTILITAIRES MESSAGERIE PRIVÉE ==========
function genererIdConversation(pseudo1, pseudo2) {
    const participants = [pseudo1.toLowerCase(), pseudo2.toLowerCase()].sort();
    return `${participants[0]}_${participants[1]}`;
}

function obtenirOuCreerConversation(pseudo1, pseudo2) {
    const id = genererIdConversation(pseudo1, pseudo2);
    let conv = cache.messagesPrives.conversations.find(c => c.id === id);
    
    if (!conv) {
        conv = {
            id,
            participants: [pseudo1, pseudo2].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())),
            dernierMessage: null,
            dateCreation: new Date().toISOString(),
            dateDernierMessage: null
        };
        cache.messagesPrives.conversations.push(conv);
    }
    
    return conv;
}

function compterMessagesNonLus(pseudo) {
    return cache.messagesPrives.messages.filter(
        m => m.destinataire === pseudo && !m.lu
    ).length;
}

function obtenirConversationsUtilisateur(pseudo) {
    return cache.messagesPrives.conversations
        .filter(c => c.participants.includes(pseudo))
        .map(c => {
            const autreParticipant = c.participants.find(p => p !== pseudo);
            const nonLus = cache.messagesPrives.messages.filter(
                m => m.conversationId === c.id && m.destinataire === pseudo && !m.lu
            ).length;
            
            return {
                ...c,
                autreParticipant,
                messagesNonLus: nonLus
            };
        })
        .sort((a, b) => new Date(b.dateDernierMessage || b.dateCreation) - new Date(a.dateDernierMessage || a.dateCreation));
}

function genererId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function extraireMentionsTexte(texte) {
    const mentions = [];
    const regex = /(^|[\s(])@([A-Za-zÀ-ÿ0-9_.-]{2,40})(?=$|[\s),.!?;:])/g;
    let match;
    while ((match = regex.exec(String(texte || ''))) !== null) {
        const utilisateur = trouverUtilisateurParPseudo(match[2]);
        if (utilisateur && !mentions.includes(utilisateur.cle)) {
            mentions.push(utilisateur.cle);
        }
    }
    return mentions;
}

function ajouterNotificationMention(cleDest, auteur, texte, contexte) {
    if (!cleDest) return false;
    if (!cache.notifications[cleDest]) cache.notifications[cleDest] = [];
    cache.notifications[cleDest].unshift({
        id: genererId(),
        type: 'mention',
        auteur: auteur || '',
        message: String(texte || '').slice(0, 200),
        contexte: contexte || '',
        lu: false,
        date: new Date().toISOString()
    });
    return true;
}

function notifierMentionsDansTexte(texte, { auteur, contexte, exclureCles = [] } = {}) {
    const auteurCle = trouverUtilisateurParPseudo(auteur)?.cle || null;
    const exclusions = new Set([...(Array.isArray(exclureCles) ? exclureCles : []), auteurCle].filter(Boolean));
    let modifie = false;
    const mentionnes = [];

    extraireMentionsTexte(texte).forEach((cle) => {
        if (exclusions.has(cle)) return;
        if (ajouterNotificationMention(cle, auteur, texte, contexte)) {
            modifie = true;
            mentionnes.push(cle);
        }
    });

    if (modifie) {
        sauver();
        if (io) {
            io.emit('donnees-mises-a-jour', { cle: 'notifications' });
            mentionnes.forEach((cleDest) => {
                io.emit('notification-mention', {
                    destinataireCle: cleDest,
                    auteur: auteur || '',
                    contexte: contexte || '',
                    message: String(texte || '').slice(0, 200)
                });
            });
        }
    }
}

function obtenirNombreWarns(pseudo) {
    const cibleInfo = trouverUtilisateurParPseudo(pseudo);
    if (!cibleInfo) return 0;
    return (cache.warns[cibleInfo.cle] || []).length;
}

function extraireMediaDepuisTexte(texte) {
    const match = String(texte || '').match(/https?:\/\/\S+\.(png|jpe?g|gif|webp|mp4|webm|ogg)(\?\S*)?/i);
    return match ? match[0] : '';
}

// ========== ENDPOINTS API MESSAGERIE PRIVÉE ==========
app.post('/api/messages-prives/envoyer', (req, res) => {
    const { expediteur, destinataire, texte, media } = req.body;
    
    if (!expediteur || !destinataire || !texte) {
        return res.status(400).json({ error: "Données manquantes" });
    }
    
    const cleExp = expediteur.toLowerCase();
    if (!cache.utilisateurs[cleExp]) {
        return res.status(403).json({ error: "Utilisateur non trouvé" });
    }
    
    const conversation = obtenirOuCreerConversation(expediteur, destinataire);
    
    const message = {
        id: genererId(),
        conversationId: conversation.id,
        auteur: expediteur,
        destinataire,
        texte,
        media: media || extraireMediaDepuisTexte(texte),
        date: new Date().toISOString(),
        lu: false,
        dateVu: null
    };
    
    cache.messagesPrives.messages.push(message);
    
    conversation.dernierMessage = {
        texte,
        auteur: expediteur,
        date: message.date,
        lu: false
    };
    conversation.dateDernierMessage = message.date;

    notifierMentionsDansTexte(texte, {
        auteur: expediteur,
        contexte: 'Message privé'
    });
    
    sauver();
    
    if (io) {
        io.emit('nouveau-message-prive', {
            message,
            conversationId: conversation.id,
            destinataire
        });
    }
    
    res.json({ success: true, message, conversation });
});

app.get('/api/messages-prives/conversations', (req, res) => {
    const pseudo = req.query.pseudo;
    
    if (!pseudo) {
        return res.status(400).json({ error: "Pseudo manquant" });
    }
    
    const conversations = obtenirConversationsUtilisateur(pseudo);
    res.json({ conversations });
});

app.get('/api/messages-prives/messages', (req, res) => {
    const { pseudo, autreParticipant } = req.query;
    
    if (!pseudo || !autreParticipant) {
        return res.status(400).json({ error: "Paramètres manquants" });
    }
    
    const conversationId = genererIdConversation(pseudo, autreParticipant);
    const messages = cache.messagesPrives.messages
        .filter(m => m.conversationId === conversationId)
        .sort((a, b) => new Date(a.date) - new Date(b.date));
    
    res.json({ messages });
});

app.post('/api/messages-prives/marquer-lu', (req, res) => {
    const { pseudo, autreParticipant } = req.body;
    
    if (!pseudo || !autreParticipant) {
        return res.status(400).json({ error: "Paramètres manquants" });
    }
    
    const conversationId = genererIdConversation(pseudo, autreParticipant);
    const maintenant = new Date().toISOString();
    
    let modifie = false;
    cache.messagesPrives.messages.forEach(m => {
        if (m.conversationId === conversationId && m.destinataire === pseudo && !m.lu) {
            m.lu = true;
            m.dateVu = maintenant;
            modifie = true;
        }
    });
    
    if (modifie) {
        const conv = cache.messagesPrives.conversations.find(c => c.id === conversationId);
        if (conv && conv.dernierMessage && conv.dernierMessage.auteur !== pseudo) {
            conv.dernierMessage.lu = true;
        }
        
        sauver();
        
        if (io) {
            io.emit('messages-lus', {
                conversationId,
                lecteur: pseudo,
                autreParticipant
            });
        }
    }
    
    res.json({ success: true });
});

app.get('/api/messages-prives/non-lus', (req, res) => {
    const pseudo = req.query.pseudo;
    
    if (!pseudo) {
        return res.status(400).json({ error: "Pseudo manquant" });
    }
    
    const count = compterMessagesNonLus(pseudo);
    res.json({ count });
});

// Supprimer un message
app.delete('/api/messages-prives/supprimer/:messageId', (req, res) => {
    const { messageId } = req.params;
    const { pseudo } = req.query;
    
    if (!pseudo || !messageId) {
        return res.status(400).json({ error: "Paramètres manquants" });
    }
    
    const messageIndex = cache.messagesPrives.messages.findIndex(m => m.id === messageId);
    
    if (messageIndex === -1) {
        return res.status(404).json({ error: "Message non trouvé" });
    }
    
    const message = cache.messagesPrives.messages[messageIndex];
    
    // Vérifier que l'utilisateur est l'auteur du message
    if (message.auteur !== pseudo) {
        return res.status(403).json({ error: "Vous ne pouvez supprimer que vos propres messages" });
    }
    
    // Supprimer le message
    cache.messagesPrives.messages.splice(messageIndex, 1);
    
    // Mettre à jour le dernier message de la conversation si nécessaire
    const conv = cache.messagesPrives.conversations.find(c => c.id === message.conversationId);
    if (conv && conv.dernierMessage && conv.dernierMessage.date === message.date) {
        const messagesConv = cache.messagesPrives.messages
            .filter(m => m.conversationId === message.conversationId)
            .sort((a, b) => new Date(b.date) - new Date(a.date));
        
        if (messagesConv.length > 0) {
            const dernierMsg = messagesConv[0];
            conv.dernierMessage = {
                texte: dernierMsg.texte,
                auteur: dernierMsg.auteur,
                date: dernierMsg.date,
                lu: dernierMsg.lu
            };
            conv.dateDernierMessage = dernierMsg.date;
        } else {
            conv.dernierMessage = null;
            conv.dateDernierMessage = null;
        }
    }
    
    sauver();
    
    if (io) {
        io.emit('message-supprime', {
            messageId,
            conversationId: message.conversationId
        });
    }
    
    res.json({ success: true });
});

// Modifier un message
app.put('/api/messages-prives/modifier/:messageId', (req, res) => {
    const { messageId } = req.params;
    const { pseudo, nouveauTexte } = req.body;
    
    if (!pseudo || !messageId || !nouveauTexte) {
        return res.status(400).json({ error: "Paramètres manquants" });
    }
    
    const message = cache.messagesPrives.messages.find(m => m.id === messageId);
    
    if (!message) {
        return res.status(404).json({ error: "Message non trouvé" });
    }
    
    // Vérifier que l'utilisateur est l'auteur du message
    if (message.auteur !== pseudo) {
        return res.status(403).json({ error: "Vous ne pouvez modifier que vos propres messages" });
    }
    
    const anciennesMentions = extraireMentionsTexte(message.texte);

    message.texte = nouveauTexte;
    message.media = extraireMediaDepuisTexte(nouveauTexte);
    message.modifie = true;
    message.dateModification = new Date().toISOString();
    
    const conv = cache.messagesPrives.conversations.find(c => c.id === message.conversationId);
    if (conv && conv.dernierMessage && conv.dernierMessage.date === message.date) {
        conv.dernierMessage.texte = nouveauTexte;
    }

    notifierMentionsDansTexte(nouveauTexte, {
        auteur: pseudo,
        contexte: 'Message privé',
        exclureCles: anciennesMentions
    });
    
    sauver();
    
    if (io) {
        io.emit('message-modifie', {
            messageId,
            conversationId: message.conversationId,
            nouveauTexte,
            media: message.media,
            dateModification: message.dateModification
        });
    }
    
    res.json({ success: true, message });
});

app.get('/api/load', (req, res) => {
    const pseudo = req.query.pseudo;
    const role = req.query.role;
    verifierExpirationsVip();
    let donneesFiltrees = { ...cache };

    if (!estRoleStaff(role)) {
        donneesFiltrees.tickets = cache.tickets.filter(t => t.auteur === pseudo);
        donneesFiltrees.staff = { messages: [], sanctions: [] };
    }

    donneesFiltrees.utilisateursEnLigne = obtenirListePresence();
    res.json(donneesFiltrees);
});

app.post('/api/reaction', (req, res) => {
    const { cle, id, emoji, pseudo } = req.body || {};
    if (!cle || !id || !emoji || !pseudo) {
        return res.status(400).json({ error: 'Paramètres manquants' });
    }
    const listes = ['annonces', 'discussions', 'discussionsRP', 'annoncesEntreprise'];
    if (!listes.includes(cle) || !Array.isArray(cache[cle])) {
        return res.status(400).json({ error: 'Clé invalide' });
    }
    const item = cache[cle].find((e) => e.id === id);
    if (!item) return res.status(404).json({ error: 'Élément introuvable' });
    if (!item.reactions) item.reactions = {};
    if (!item.reactions[emoji]) item.reactions[emoji] = [];
    const idx = item.reactions[emoji].indexOf(pseudo);
    if (idx >= 0) item.reactions[emoji].splice(idx, 1);
    else item.reactions[emoji].push(pseudo);
    if (!item.reactions[emoji].length) delete item.reactions[emoji];
    sauver();
    if (io) io.emit('donnees-mises-a-jour', { cle });
    res.json({ success: true, reactions: item.reactions });
});

app.post('/api/notifications/lire', (req, res) => {
    const { pseudo } = req.body || {};
    const cle = String(pseudo || '').toLowerCase();
    if (!cle || !cache.notifications[cle]) {
        return res.json({ success: true });
    }
    cache.notifications[cle].forEach((n) => { n.lu = true; });
    sauver();
    res.json({ success: true });
});

app.get('/api/presence', (req, res) => {
    res.json({ utilisateurs: obtenirListePresence() });
});

app.post('/api/presence', (req, res) => {
    const { pseudo, id } = req.body || {};
    const clientId = String(id || req.ip || 'anon').slice(0, 64);
    if (typeof pseudo === 'string') {
        const nom = pseudo.trim();
        const cleClient = `http-${clientId}`;
        if (nom) {
            const cleUser = nom.toLowerCase();
            const compte = cache.utilisateurs?.[cleUser];
            utilisateursEnLigne.set(cleClient, compte?.pseudo || nom);
        } else {
            utilisateursEnLigne.delete(cleClient);
        }
        diffuserPresence();
    }
    res.json({ utilisateurs: obtenirListePresence() });
});

app.post('/api/roles/changer', (req, res) => {
    const { pseudo, cleUser, nouveauRole } = req.body || {};
    if (!pseudo || !cleUser || !nouveauRole) {
        return res.status(400).json({ error: 'Paramètres manquants' });
    }

    const staffInfo = trouverUtilisateurParPseudo(pseudo);
    if (!staffInfo) {
        return res.status(403).json({ error: 'Utilisateur non trouvé' });
    }

    // Vérifier que l'utilisateur est staff
    if (!estRoleStaff(staffInfo.user.role)) {
        return res.status(403).json({ error: 'Accès staff requis pour modifier les rôles' });
    }

    const roleCible = String(nouveauRole).toLowerCase();
    if (roleCible === 'fondateur' && staffInfo.user.role.toLowerCase() !== 'fondateur') {
        return res.status(403).json({ error: 'Seul un Fondateur peut attribuer ce rôle' });
    }

    const cibleInfo = trouverUtilisateurParCle(String(cleUser));
    if (!cibleInfo) return res.status(404).json({ error: 'Utilisateur introuvable' });

    cache.utilisateurs[cibleInfo.cle].role = nouveauRole;
    sauver();
    if (io) io.emit('donnees-mises-a-jour', { cle: 'utilisateurs' });
    res.json({ success: true, cle: cibleInfo.cle, role: nouveauRole });
});

app.post('/api/boutique/commandes/:id/traiter', (req, res) => {
    const { id } = req.params;
    const { pseudo, action, motif } = req.body || {};
    if (!pseudo || !action) {
        return res.status(400).json({ error: 'Paramètres manquants' });
    }

    const staffInfo = trouverUtilisateurParPseudo(pseudo);
    if (!staffInfo || !estRoleStaff(staffInfo.user.role)) {
        return res.status(403).json({ error: 'Accès staff refusé' });
    }

    if (!cache.boutique.commandes) cache.boutique.commandes = [];
    const commande = cache.boutique.commandes.find(c => c.id === id);
    if (!commande) return res.status(404).json({ error: 'Commande introuvable' });
    if (commande.statut !== 'en_attente') {
        return res.status(400).json({ error: 'Cette commande a déjà été traitée' });
    }

    const cleClient = commande.cle || trouverUtilisateurParPseudo(commande.pseudo)?.cle;
    const pack = commande.pack;

    if (action === 'accepter') {
        commande.statut = 'acceptee';
        commande.traitePar = staffInfo.user.pseudo;
        commande.dateTraitement = new Date().toISOString();

        if (cleClient && cache.utilisateurs[cleClient]) {
            const expiration = new Date(Date.now() + DUREE_VIP_MS).toISOString();
            cache.utilisateurs[cleClient].vip = pack;
            cache.utilisateurs[cleClient].vipExpiration = expiration;
        }

        if (cleClient) {
            if (!cache.notifications[cleClient]) cache.notifications[cleClient] = [];
            cache.notifications[cleClient].unshift({
                id: genererId(),
                type: 'boutique_acceptee',
                message: `✅ Ta commande « ${commande.packNom || pack} » a été acceptée par le staff ! Grade actif 1 mois.`,
                lu: false,
                date: new Date().toISOString(),
                contexte: 'Boutique'
            });
        }
    } else if (action === 'refuser') {
        commande.statut = 'refusee';
        commande.traitePar = staffInfo.user.pseudo;
        commande.dateTraitement = new Date().toISOString();
        commande.motifRefus = motif || 'Refusée par le staff';

        if (cleClient) {
            if (!cache.boutique.points) cache.boutique.points = {};
            cache.boutique.points[cleClient] = (cache.boutique.points[cleClient] || 0) + (commande.prix || 0);

            if (!cache.notifications[cleClient]) cache.notifications[cleClient] = [];
            cache.notifications[cleClient].unshift({
                id: genererId(),
                type: 'boutique_refusee',
                message: `❌ Ta commande « ${commande.packNom || pack} » a été refusée. Points remboursés.`,
                lu: false,
                date: new Date().toISOString(),
                contexte: 'Boutique'
            });
        }
    } else {
        return res.status(400).json({ error: 'Action invalide' });
    }

    sauver();
    if (io) io.emit('donnees-mises-a-jour', { cle: 'boutique' });
    res.json({ success: true, commande });
});

// Endpoint pour gérer les warns
app.post('/api/warns/ajouter', (req, res) => {
    const { pseudo, ciblePseudo, motif } = req.body;
    
    if (!pseudo || !ciblePseudo || !motif) {
        return res.status(400).json({ error: 'Paramètres manquants' });
    }
    
    const staffInfo = trouverUtilisateurParPseudo(pseudo);
    if (!staffInfo || !estRoleStaff(staffInfo.user.role)) {
        return res.status(403).json({ error: 'Accès staff refusé' });
    }
    
    const cibleInfo = trouverUtilisateurParCle(String(ciblePseudo));
    if (!cibleInfo) {
        return res.status(404).json({ error: 'Utilisateur introuvable' });
    }
    
    const cleCible = cibleInfo.cle;
    if (!cache.warns[cleCible]) cache.warns[cleCible] = [];
    
    cache.warns[cleCible].push({
        id: genererId(),
        motif,
        staff: staffInfo.user.pseudo,
        date: new Date().toISOString()
    });
    
    // Notification pour l'utilisateur averti
    if (!cache.notifications[cleCible]) cache.notifications[cleCible] = [];
    cache.notifications[cleCible].unshift({
        id: genererId(),
        type: 'warn',
        message: `⚠️ Tu as reçu un avertissement : ${motif}`,
        lu: false,
        date: new Date().toISOString(),
        contexte: 'Modération'
    });
    
    sauver();
    if (io) io.emit('donnees-mises-a-jour', { cle: 'warns' });
    
    res.json({ success: true, warns: cache.warns[cleCible] });
});

app.post('/api/warns/retirer', (req, res) => {
    const { pseudo, ciblePseudo, warnId } = req.body;
    
    if (!pseudo || !ciblePseudo) {
        return res.status(400).json({ error: 'Paramètres manquants' });
    }
    
    const staffInfo = trouverUtilisateurParPseudo(pseudo);
    if (!staffInfo || !estRoleStaff(staffInfo.user.role)) {
        return res.status(403).json({ error: 'Accès staff refusé' });
    }
    
    const cibleInfo = trouverUtilisateurParCle(String(ciblePseudo));
    if (!cibleInfo) {
        return res.status(404).json({ error: 'Utilisateur introuvable' });
    }
    
    const cleCible = cibleInfo.cle;
    if (!cache.warns[cleCible]) cache.warns[cleCible] = [];
    
    if (warnId) {
        // Retirer un warn spécifique
        cache.warns[cleCible] = cache.warns[cleCible].filter(w => w.id !== warnId);
    } else {
        // Retirer le dernier warn
        cache.warns[cleCible].pop();
    }
    
    sauver();
    if (io) io.emit('donnees-mises-a-jour', { cle: 'warns' });
    
    res.json({ success: true, warns: cache.warns[cleCible] });
});

app.get('/api/warns/:pseudo', (req, res) => {
    const { pseudo } = req.params;
    const cibleInfo = trouverUtilisateurParCle(String(pseudo));
    
    if (!cibleInfo) {
        return res.status(404).json({ error: 'Utilisateur introuvable' });
    }
    
    const warns = cache.warns[cibleInfo.cle] || [];
    res.json({ warns, count: warns.length });
});

app.post('/api/save', (req, res) => {
    const { cle, donnees, pseudo } = req.body;
    const utilisateur = pseudo ? cache.utilisateurs[String(pseudo).toLowerCase()] : null;
    const roleUtilisateur = utilisateur ? utilisateur.role : '';
    if (cle === 'staff' && !estRoleStaff(roleUtilisateur)) {
        return res.status(403).json({ error: "Accès staff refusé" });
    }
    if (cache.hasOwnProperty(cle)) {
        // Détecter si un nouveau ticket est créé
        let nouveauTicket = null;
        if (cle === 'tickets' && Array.isArray(donnees) && Array.isArray(cache[cle])) {
            const ancienNbTickets = cache[cle].length;
            const nouveauNbTickets = donnees.length;
            console.log(`[Ticket Debug] Ancien: ${ancienNbTickets}, Nouveau: ${nouveauNbTickets}`);
            if (nouveauNbTickets > ancienNbTickets) {
                // Un nouveau ticket a été ajouté (le premier du tableau)
                nouveauTicket = donnees[0];
                console.log(`[Ticket Debug] Nouveau ticket détecté:`, nouveauTicket);
            }
        }
        
        cache[cle] = donnees;
        sauver();
        if (io) io.emit('donnees-mises-a-jour', { cle });
        
        // Émettre un événement spécifique pour les staff quand un nouveau ticket est créé
        if (nouveauTicket && io) {
            console.log(`[Ticket Debug] Émission événement nouveau-ticket-staff`);
            io.emit('nouveau-ticket-staff', {
                ticket: nouveauTicket,
                auteur: nouveauTicket.auteur,
                sujet: nouveauTicket.sujet,
                date: nouveauTicket.date
            });
            
            // Ajouter une notification pour tous les staff
            Object.keys(cache.utilisateurs).forEach(cle => {
                const user = cache.utilisateurs[cle];
                if (estRoleStaff(user.role)) {
                    if (!cache.notifications[cle]) cache.notifications[cle] = [];
                    cache.notifications[cle].unshift({
                        id: genererId(),
                        type: 'nouveau_ticket',
                        message: `🎫 Nouveau ticket de ${nouveauTicket.auteur} : ${nouveauTicket.sujet}`,
                        lu: false,
                        date: new Date().toISOString(),
                        contexte: 'Support'
                    });
                }
            });
            sauver();
            if (io) io.emit('donnees-mises-a-jour', { cle: 'notifications' });
        }
        
        return res.json({ success: true });
    }
    res.status(400).json({ error: "Clé invalide" });
});

app.get('/api/server-status', async (req, res) => {
    const gm = await obtenirStatutGamemonitoring();
    if (gm) return res.json(gm);

    try {
        if (fs.existsSync(SERVER_STATUS_PATH)) {
            const contenu = fs.readFileSync(SERVER_STATUS_PATH, 'utf8').trim();
            if (contenu) {
                const statut = JSON.parse(contenu);
                return res.json({ ...statut, online: statut.online !== false });
            }
        }
    } catch (e) {
        console.error("Erreur lecture server.json :", e);
    }

    res.json({
        online: true,
        name: "Côte d'Azur RolePlay",
        map: '—',
        players: [],
        numplayers: 0,
        maxplayers: '?',
        source: 'defaut'
    });
});

// Route d'upload de fichiers
app.post('/api/upload', upload.single('file'), (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'Aucun fichier uploadé' });
        }
        
        // URL publique du fichier
        const fileUrl = `https://frenchrivierarp.fr/uploads/${req.file.filename}`;
        
        res.json({
            success: true,
            url: fileUrl,
            filename: req.file.filename,
            size: req.file.size
        });
    } catch (error) {
        console.error('Erreur upload:', error);
        res.status(500).json({ error: 'Erreur lors de l\'upload' });
    }
});

// Servir les fichiers uploadés
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

app.get('/', (req, res) => {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.sendFile(path.join(__dirname, 'index.html'));
});

let optionsHttps = {};
let serveurHttp;
try {
    optionsHttps = {
        key: fs.readFileSync('/etc/letsencrypt/live/frenchrivierarp.fr/privkey.pem'),
        cert: fs.readFileSync('/etc/letsencrypt/live/frenchrivierarp.fr/fullchain.pem')
    };
    serveurHttp = https.createServer(optionsHttps, app);
    serveurHttp.listen(PORT, '0.0.0.0', () => {
        console.log(` Serveur Forum sécurisé (HTTPS) : https://frenchrivierarp.fr`);
    });
} catch (err) {
    console.log("[Attention] Certificats SSL introuvables, bascule HTTP port 80...");
    serveurHttp = http.createServer(app);
    serveurHttp.listen(80, '0.0.0.0', () => {
        console.log(` Serveur Forum HTTP : http://frenchrivierarp.fr`);
    });
}

io = new Server(serveurHttp, {
    cors: { origin: '*' },
    transports: ['websocket', 'polling']
});
io.on('connection', (socket) => {
    console.log(`[Temps réel] Client connecté (${socket.id})`);
    socket.emit('presence-mise-a-jour', obtenirListePresence());

    socket.on('presence', (pseudo) => {
        if (typeof pseudo !== 'string') return;
        const nom = pseudo.trim();
        if (nom) {
            const cle = nom.toLowerCase();
            const compte = cache.utilisateurs?.[cle];
            utilisateursEnLigne.set(socket.id, compte?.pseudo || nom);
        } else {
            utilisateursEnLigne.delete(socket.id);
        }
        diffuserPresence();
    });

    socket.on('en-train-ecrire', ({ expediteur, destinataire, enCours }) => {
        if (!expediteur || !destinataire) return;
        
        const cle = genererIdConversation(expediteur, destinataire);
        
        if (enCours) {
            enTrainDEcrire.set(cle, expediteur);
        } else {
            enTrainDEcrire.delete(cle);
        }
        
        io.emit('statut-ecriture', {
            conversationId: cle,
            expediteur,
            destinataire,
            enCours
        });
    });

    socket.on('disconnect', () => {
        utilisateursEnLigne.delete(socket.id);
        diffuserPresence();
        console.log(`[Temps réel] Client déconnecté (${socket.id})`);
    });
});
