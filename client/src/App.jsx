import { BrowserRouter, HashRouter, Routes, Route, Navigate } from 'react-router-dom'
import Layout from './components/Layout'
import RequireAuth from './components/RequireAuth'
import RequireOwner from './components/RequireOwner'
import RequireWarehouse from './components/RequireWarehouse'
import Login from './pages/Login'
import SharedCashier from './pages/SharedCashier'
import ActivateDevice from './pages/ActivateDevice'
import Register from './pages/Register'
import RecuperarContrasena from './pages/RecuperarContrasena'
import Bienvenida from './pages/Bienvenida'
import Admin from './pages/Admin'
import Dashboard from './pages/Dashboard'
import Products from './pages/Products'
import POS from './pages/POS'
import Sales from './pages/Sales'
import Caja from './pages/Caja'
import Divisas from './pages/Divisas'
import Almacen from './pages/Almacen'
import Cajeros from './pages/Cajeros'
import Auditoria from './pages/Auditoria'
import Contabilidad from './pages/Contabilidad'
import Inventario from './pages/Inventario'
import ImportarProductos from './pages/ImportarProductos'
import CargarMercancia from './pages/CargarMercancia'
import CatalogoPublico from './pages/CatalogoPublico'
import TiendaOnline from './pages/TiendaOnline'
import { isElectron } from './lib/api'

// BrowserRouter necesita una URL real de servidor (usa el History API sobre
// el pathname) — bajo file:// ese pathname es la ruta completa al archivo en
// disco, así que ninguna ruta matchea nunca. HashRouter (usa el fragmento
// #/pos) no tiene ese problema y funciona igual de bien empaquetado.
const Router = isElectron() ? HashRouter : BrowserRouter

export default function App() {
  return (
    <Router>
      <Routes>
        <Route path="/login"    element={<Login />} />
        <Route path="/cajero" element={<SharedCashier />} />
        <Route path="/activar" element={<ActivateDevice />} />
        <Route path="/register" element={<Register />} />
        <Route path="/recuperar" element={<RecuperarContrasena />} />
        {/* Tienda pública de un negocio: el enlace compartible por WhatsApp.
            Sin sesión ni Layout del POS — el cliente solo mira y reserva. */}
        <Route path="/t/:slug" element={<CatalogoPublico />} />

        <Route element={<RequireAuth />}>
          {/* Cartel tras registrarse: prueba de 7 días + plan pendiente de
              confirmación. Sin el Layout (no es una pantalla de trabajo). */}
          <Route path="/bienvenida" element={<Bienvenida />} />

          <Route path="/" element={<Layout />}>
            <Route index element={<Navigate to="/pos" replace />} />
            <Route path="pos"  element={<POS />} />
            <Route path="caja" element={<Caja />} />
            {/* Cualquier cuenta compra divisas; el historial lo ve solo el dueño. */}
            <Route path="divisas" element={<Divisas />} />
            {/* El empleado entra para dar de alta productos nuevos; la
                pantalla le oculta editar, borrar, importar. Cualquier cuenta
                puede contar inventario (el servidor registra quién y el dueño lo ve). */}
            <Route path="products" element={<Products />} />
            <Route path="sales" element={<Sales />} />
            {/* Todas las cuentas usan el almacén (alta, edición, importación,
                borrado y transferencia); el servidor registra quién lo hizo
                y solo la principal ve ese historial. */}
            <Route element={<RequireWarehouse />}>
              <Route path="almacen" element={<Almacen />} />
              <Route path="almacen/importar" element={<ImportarProductos target="almacen" />} />
            </Route>
            {/* El conteo de inventario lo puede hacer cualquier cuenta; el dueño ve
                quién contó. Pero solo el dueño ve el historial de conteos. */}
            <Route path="inventario" element={<Inventario />} />

            {/* El análisis agregado y la auditoría siguen siendo de la cuenta principal. */}
            <Route element={<RequireOwner />}>
              <Route path="dashboard" element={<Dashboard />} />
              <Route path="cajeros"    element={<Cajeros />} />
              {/* Los informes viven en la nube; en el escritorio offline no hay nada que ver. */}
              <Route path="auditoria"  element={<Auditoria />} />
              <Route path="contabilidad" element={<Contabilidad />} />
              {/* La tienda online vive en la nube: el catálogo público y sus
                  reservas. En el escritorio offline no hay nada que ver. */}
              <Route path="tienda-online" element={<TiendaOnline />} />
              <Route path="products/importar" element={<ImportarProductos />} />
              <Route path="products/cargar" element={<CargarMercancia />} />
            </Route>

            {/* Panel de administración: confirmar tiendas nuevas (el servidor
                además exige ADMIN_EMAILS; Admin.jsx redirige si no aplica). */}
            <Route path="admin" element={<Admin />} />
          </Route>
        </Route>
      </Routes>
    </Router>
  )
}
