# Archive : sketches du dossier Arduino du PC (copie du 2026-12-24)

Copie telle quelle des sketches trouvés dans `Documents\Arduino` sur le PC de développement.
Ils n'étaient dans aucun dépôt. Ils sont archivés ici pour ne rien perdre et pour pouvoir
comparer avec ce qui tourne réellement sur un capteur. **Ne pas flasher depuis ce dossier** :
les versions à flasher sont dans `firmware/templates/`.

| Dossier | Date du fichier | Ce que c'est |
|---|---|---|
| `TX_C4001_1` | 2026-02-28 | C4001, identifiant `TX02` écrit en dur |
| `RX_LD2450` | 2026-03-01 | Récepteur, plus ancien que `templates/RX` (pas de champ d'état XAVER) |
| `Gravity_MW_V2` | 2026-03-10 | Gravity SEN0192, batterie fixe 4,10 V, 14 dBm : plus ancien que `templates/TX_Gravity_MW_V2` |
| `sketch_oct13a` | 2026-03-13 | Gravity SEN0192, identifiant `TX03` écrit en dur, 8 dBm |
| `TX_XAVER` | 2026-04-01 | Fichier factice pour le nœud XAVER |
| `TX_LD2450` | 2026-04-10 | LD2450 « éco » : Wi-Fi/BT coupés, écran éteint après 3 s, envoi 1 s en présence et 5 s en absence |
| `TX_C4001` | 2026-04-10 | C4001 « éco » : Wi-Fi/BT coupés, envoi 1 s en présence et 5 s en absence |

Les deux versions « éco » du 10 avril n'ont jamais été intégrées à `templates/` : l'envoi toutes
les 5 s en absence va contre le besoin d'un état du capteur presque en temps réel.
