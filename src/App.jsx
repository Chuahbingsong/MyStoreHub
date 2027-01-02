import { Navigate, Route, Routes } from 'react-router-dom'
import ErrorBoundary from '@/components/ErrorBoundary'
import AppShell from '@/components/layout/AppShell'
import Login from '@/pages/Login'
import Dashboard from '@/pages/Dashboard'
import Orders from '@/pages/Orders'
import BulkPrint from '@/pages/BulkPrint'
import Products from '@/pages/Products'
import ProductDetail from '@/pages/ProductDetail'
import ProductCreate from '@/pages/ProductCreate'
import Boost from '@/pages/Boost'
import FlashDeals from '@/pages/FlashDeals'
import Inventory from '@/pages/Inventory'
import Analytics from '@/pages/Analytics'
import Sales from '@/pages/Sales'
import RevenueBreakdown from '@/pages/RevenueBreakdown'
import Settings from '@/pages/Settings'
import Scan from '@/pages/Scan'
import Shipping from '@/pages/Shipping'
import Promotions from '@/pages/Promotions'
import ListingCheck from '@/pages/ListingCheck'
import ListingUpload from '@/pages/ListingUpload'

function App() {
  return (
    <ErrorBoundary>
      <Routes>
        <Route path="/" element={<Navigate to="/login" replace />} />
        <Route path="/login" element={<Login />} />
        <Route
          path="/dashboard"
          element={
            <AppShell>
              <Dashboard />
            </AppShell>
          }
        />
        <Route
          path="/sales"
          element={
            <AppShell>
              <Sales />
            </AppShell>
          }
        />
        <Route
          path="/revenue"
          element={
            <AppShell>
              <RevenueBreakdown />
            </AppShell>
          }
        />
        <Route
          path="/orders"
          element={
            <AppShell>
              <Orders />
            </AppShell>
          }
        />
        <Route
          path="/bulk-print"
          element={
            <AppShell>
              <BulkPrint />
            </AppShell>
          }
        />
        <Route
          path="/products"
          element={
            <AppShell>
              <Products />
            </AppShell>
          }
        />
        <Route
          path="/products/new"
          element={
            <AppShell>
              <ProductCreate />
            </AppShell>
          }
        />
        <Route
          path="/products/copy"
          element={
            <AppShell>
              <ProductCreate />
            </AppShell>
          }
        />
        <Route
          path="/products/:storeId/:productId"
          element={
            <AppShell>
              <ProductDetail />
            </AppShell>
          }
        />
        <Route
          path="/boost"
          element={
            <AppShell>
              <Boost />
            </AppShell>
          }
        />
        <Route
          path="/discounts"
          element={
            <AppShell>
              <Promotions key="discount" kind="discount" />
            </AppShell>
          }
        />
        <Route
          path="/vouchers"
          element={
            <AppShell>
              <Promotions key="voucher" kind="voucher" />
            </AppShell>
          }
        />
        {/* The old combined page, split into the two above. */}
        <Route path="/promotions" element={<Navigate to="/discounts" replace />} />
        <Route
          path="/flash-deals"
          element={
            <AppShell>
              <FlashDeals />
            </AppShell>
          }
        />
        <Route
          path="/inventory"
          element={
            <AppShell>
              <Inventory />
            </AppShell>
          }
        />
        <Route
          path="/analytics"
          element={
            <AppShell>
              <Analytics />
            </AppShell>
          }
        />
        <Route
          path="/settings"
          element={
            <AppShell>
              <Settings />
            </AppShell>
          }
        />
        <Route
          path="/scan"
          element={
            <AppShell>
              <Scan />
            </AppShell>
          }
        />
        <Route
          path="/listing-upload"
          element={
            <AppShell>
              <ListingUpload />
            </AppShell>
          }
        />
        <Route
          path="/listing-check"
          element={
            <AppShell>
              <ListingCheck />
            </AppShell>
          }
        />
        <Route
          path="/shipping"
          element={
            <AppShell>
              <Shipping />
            </AppShell>
          }
        />
      </Routes>
    </ErrorBoundary>
  )
}

export default App
