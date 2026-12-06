// The package exists so SwiftPM resolves and builds RevenueCat; the shell
// links the dependency's object file directly. This target only keeps the
// package well-formed.
import RevenueCat

public enum ManoramaBillingShim {}
