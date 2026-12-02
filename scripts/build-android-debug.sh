#!/usr/bin/env bash
# Compila el APK de DEBUG de Al Día para Android.
#
#   scripts/build-android-debug.sh            # flavor prod (habla con el servidor de producción)
#   scripts/build-android-debug.sh local      # flavor local (http://10.0.2.2:3001/api/, para el emulador)
#   RUN_TESTS=1 scripts/build-android-debug.sh   # además corre las pruebas JVM
#
# Variables opcionales:
#   JAVA_HOME          JDK 17-21. Por defecto, el JBR de Android Studio (el JDK del sistema puede ser el 25, que el
#                      plugin de Android todavía no soporta).
#   ANDROID_HOME       SDK de Android con platforms/android-36. Por defecto ~/Library/Android/sdk.
#   GRADLE_USER_HOME   Dónde guardar la caché de Gradle (descarga Gradle 8.14.3 y las dependencias la primera vez).
#
# El APK de debug va firmado con la clave de DEBUG de Gradle. No crea ni lee ninguna llave de distribución: la firma de
# release la hace el dueño (ver docs/android-apk.md).
set -euo pipefail

cd "$(dirname "$0")/../android"

FLAVOR="${1:-prod}"
case "$FLAVOR" in
  prod) VARIANT="Prod" ;;
  local) VARIANT="Local" ;;
  *) echo "Flavor desconocido: $FLAVOR (usa prod o local)" >&2; exit 2 ;;
esac

export JAVA_HOME="${JAVA_HOME:-/Applications/Android Studio.app/Contents/jbr/Contents/Home}"
if [ ! -x "$JAVA_HOME/bin/java" ]; then
  echo "No encuentro un JDK en JAVA_HOME=$JAVA_HOME. Instala Android Studio o apunta JAVA_HOME a un JDK 17-21." >&2
  exit 1
fi
JAVA_MAJOR="$("$JAVA_HOME/bin/java" -version 2>&1 | sed -n '1s/.*version "\([0-9]*\).*/\1/p')"
if [ -z "$JAVA_MAJOR" ] || [ "$JAVA_MAJOR" -lt 17 ] || [ "$JAVA_MAJOR" -gt 21 ]; then
  echo "El JDK de $JAVA_HOME es el ${JAVA_MAJOR:-desconocido}; el proyecto necesita 17-21 (recomendado 21)." >&2
  exit 1
fi

export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
if [ ! -d "$ANDROID_HOME/platforms/android-36" ]; then
  echo "Falta platforms/android-36 en ANDROID_HOME=$ANDROID_HOME (instálalo con Android Studio > SDK Manager)." >&2
  exit 1
fi

TASKS=(":app:assemble${VARIANT}Debug")
if [ "${RUN_TESTS:-0}" = "1" ]; then TASKS=(":app:test${VARIANT}DebugUnitTest" "${TASKS[@]}"); fi

echo "JDK $JAVA_MAJOR · SDK $ANDROID_HOME · tareas: ${TASKS[*]}"
./gradlew --console=plain "${TASKS[@]}"

APK="app/build/outputs/apk/$FLAVOR/debug/app-$FLAVOR-debug.apk"
if [ ! -f "$APK" ]; then echo "No se generó $APK" >&2; exit 1; fi
echo
echo "APK listo: android/$APK"
ls -lh "$APK" | awk '{print "Tamaño: " $5}'
shasum -a 256 "$APK" | awk '{print "SHA-256: " $1}'
