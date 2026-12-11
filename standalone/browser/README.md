# WebGPUStudio standalone · JavaScript + WGSL

## Français

Extrais l’archive. Depuis le dossier qui contient `index.html`, démarre un serveur HTTP local. Si Python 3 est installé, tu peux utiliser cette commande.

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

Ouvre ensuite `http://localhost:8000` dans un navigateur compatible WebGPU. L’application fonctionne aussi sur un hébergement HTTPS. Elle inclut tous ses fichiers et n’utilise aucun service externe.

La simulation démarre en pause, à l’état enregistré dans l’archive. **Un pas** exécute une fois l’ensemble des passes actives et de leurs boucles. **Réinitialiser** restaure les données initiales. Le sélecteur permet de prévisualiser le tampon courant si une vue a été exportée et de télécharger ses données binaires complètes. La vue 2D affiche une coupe XY. La vue 3D affiche un volume échantillonné.

Pour modifier la simulation exportée, édite les shaders WGSL dans `simulation/`, puis recharge la page. Les fichiers binaires suivent l’ordre X, Y, Z et utilisent des composantes 32 bits en petit-boutiste. Les cellules `vec3<f32>` occupent 16 octets, dont 4 de remplissage.

## English

Extract the archive and serve the folder containing `index.html` over localhost or HTTPS. For a local server with Python 3, run `python3 -m http.server 8000 --bind 127.0.0.1` from that folder, then open `http://localhost:8000` in a WebGPU-compatible browser. The app includes all its files and uses no external services.

The simulation opens paused at the exported state. **Step** runs all active passes and their loops once. **Reset** restores the starting data. Choose a buffer to preview it if a view was exported and to download its complete binary contents. The 2D view shows one XY slice. The 3D view shows a sampled volume.

Edit the WGSL files in `simulation/` and reload the page to use modified shaders. Binary data uses little-endian 32-bit components in X, Y, Z order, with four bytes of padding per `vec3<f32>` cell.
