# APK de Android de Al Día POS

**La app Android ya existe**: es nativa (Kotlin + Jetpack Compose, `android/`, ID `cu.mypimes.pos`, versión actual en `android/app/build.gradle.kts`). Esta guía explica cómo sacar un APK de forma repetible y cómo lo firma el dueño para distribuirlo. No se publica nada en Google Play desde este repositorio.

## 1. APK de debug (para probar o instalar a mano)

Requisitos (en macOS, ya instalados con Android Studio):

- **JDK 17–21**. El proyecto usa el 21 del JBR de Android Studio. El JDK del sistema puede ser el 25 y **no** sirve para el plugin de Android.
- **Android SDK** con `platforms/android-36` (Android Studio ▸ SDK Manager).
- Conexión a Internet la primera vez (Gradle 8.14.3 y las dependencias se descargan y quedan en caché).

```sh
scripts/build-android-debug.sh            # flavor prod: habla con el servidor de producción
scripts/build-android-debug.sh local      # flavor local: http://10.0.2.2:3001/api/ (emulador + backend local)
RUN_TESTS=1 scripts/build-android-debug.sh   # además corre las pruebas JVM
```

El script fija `JAVA_HOME` al JBR de Android Studio si no lo indicas, comprueba la versión del JDK y del SDK, y al final imprime la ruta, el tamaño y el SHA-256:

```
android/app/build/outputs/apk/prod/debug/app-prod-debug.apk      # ID cu.mypimes.pos.debug
android/app/build/outputs/apk/local/debug/app-local-debug.apk    # ID cu.mypimes.pos.local.debug
```

Variables opcionales: `JAVA_HOME`, `ANDROID_HOME`, `GRADLE_USER_HOME` (dónde guardar la caché de Gradle).

> El APK `prod` de debug **usa datos reales** de la tienda en producción: las ventas que registres son reales.

### Instalar en un teléfono

1. En el teléfono: Ajustes ▸ Opciones de desarrollador ▸ **Depuración USB** (y, si lo copias a mano, permitir «instalar apps desconocidas» para el gestor de archivos).
2. Con el teléfono conectado: `adb install -r android/app/build/outputs/apk/prod/debug/app-prod-debug.apk` (`-r` actualiza conservando los datos y las ventas pendientes). `adb devices` muestra el identificador si hay varios.
3. O copia el archivo al teléfono y ábrelo desde el gestor de archivos.

Un APK de debug lleva la clave de **depuración** de Gradle: sirve para probar, pero **no** se puede actualizar encima con uno de release (otra firma) ni subir a Google Play.

## 2. APK de release (firma del dueño)

Este repositorio **no contiene ninguna llave** y nadie más que el dueño debe crearla. El `build.gradle.kts` ya busca la configuración de firma **fuera del repo**, en `~/.aldia-signing/keystore.properties`; si no existe, `assembleProdRelease` produce un APK **sin firmar**.

1. **Crear la llave** (una sola vez, fuera del repositorio):

   ```sh
   mkdir -p ~/.aldia-signing && chmod 700 ~/.aldia-signing
   keytool -genkeypair -v -keystore ~/.aldia-signing/aldia-release.jks -alias aldia \
     -keyalg RSA -keysize 4096 -validity 10000
   ```

   Guarda **una copia de respaldo** del `.jks` y de las contraseñas en un lugar seguro (si la pierdes, no podrás publicar actualizaciones de la misma app).
2. **Crear `~/.aldia-signing/keystore.properties`** (no se versiona; `*.jks`, `*.keystore` y `keystore.properties` están en `.gitignore`):

   ```properties
   storeFile=/Users/TU_USUARIO/.aldia-signing/aldia-release.jks
   storePassword=...
   keyAlias=aldia
   keyPassword=...
   ```
3. **Compilar** con el mismo JDK 21 y SDK:

   ```sh
   cd android
   ./gradlew :app:assembleProdRelease     # APK  → app/build/outputs/apk/prod/release/app-prod-release.apk
   ./gradlew :app:bundleProdRelease       # AAB  → para Google Play (Play App Signing)
   ```
4. **Comprobar la firma**: `"$ANDROID_HOME/build-tools/36.1.0/apksigner" verify --verbose --print-certs app/build/outputs/apk/prod/release/app-prod-release.apk`.
5. Antes de cada versión nueva, subir `versionCode` (y `versionName`) en `android/app/build.gradle.kts`.

El release usa `isMinifyEnabled = true` (R8): prueba el APK de release en un teléfono real antes de repartirlo.

## 3. Alternativas que se descartaron (por ahora)

| Opción | Por qué no |
|---|---|
| **TWA / Bubblewrap** sobre la PWA | Exige un dominio propio con `assetlinks.json` y la huella de la llave de release; sin ella muestra la barra del navegador. El offline dependería del service worker. |
| **Capacitor** (WebView con el build de Vite) | El cliente usa rutas `/api` relativas: habría que añadir una base de API configurable y revisar CORS, tocando el código web y el de escritorio. |

La app nativa ya cubre el flujo de caja con cola offline propia (Room + WorkManager); si falta alguna pantalla de la web, lo razonable es añadirla a la app nativa.
