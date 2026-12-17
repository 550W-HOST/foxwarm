namespace Foxwarm.NodeApp;

// The Foxwarm fox as a one-color glyph for the macOS menu-bar template image, which can't
// use the colored app icon: the mark of the WebUI favicon (packages/webui/public/favicon.svg,
// from OpenMoji, CC BY-SA 4.0; its attribution ships in the bundle). The path data is the
// favicon's, read once into segments in a unit square, y down; the host scales and flips them.
internal static class NodeAppFoxGlyph
{
    internal enum Kind
    {
        Move,
        Line,
        Curve,
        Close,
    }

    // A point is (X, Y); a curve's control points are (X1, Y1) and (X2, Y2).
    internal readonly record struct Segment(Kind Kind, double X, double Y, double X1 = 0, double Y1 = 0, double X2 = 0, double Y2 = 0);

    // The favicon's viewBox: a square whose corner is (OriginX, OriginY).
    internal const double OriginX = 148.41;
    internal const double OriginY = 24.91;
    internal const double Side = 552.17;

    private const string PathData =
        "M411.24,46.65c3.37,8.92,6.55,17.41,9.79,25.88,7.3,19.08,14.73,38.1,21.85,57.25,1.14,3.06,3.17,"
        + "2.86,5.43,3.16,2.42,.32,4.31,.29,5.78-2.4,10.71-19.49,22.72-38.16,36.11-55.91,6.32-8.38,13"
        + "-16.5,19.96-25.31,.41,1.6,.74,2.31,.76,3.04,.31,10.49,2.56,20.78,3.15,31.26,.53,9.44,2.06,"
        + "18.83,2.41,28.26,.62,16.72,.63,33.46,1.03,50.18,.04,1.58,.65,3.57,1.71,4.66,24,24.54,39.63,"
        + "53.51,46.66,87.12,1.87,8.94,5.9,16.44,13.34,22.31,17.46,13.75,34.58,27.92,51.87,41.89,.79,.64,"
        + "1.8,.99,2.71,1.49-13.78,35.44-38.55,51.77-73.6,48.93-7.79-.63-15.64-3.83-22.88-7.12-6.62-3.01"
        + "-13.24-4.41-20.3-4.26-21.68,.45-42.87,3.48-62.57,13.19-22.22,10.96-37.82,27.58-43.3,52.36-3.78,"
        + "17.09-1.35,33.07,8.73,47.81,14.06,20.56,27.63,41.45,36.88,64.74,2.43,6.12,4.05,12.57,6.04,"
        + "18.86-.38,.19-.77,.37-1.15,.56-1.15-1.32-2.28-2.65-3.46-3.94-11.6-12.66-26.12-20.81-42.25"
        + "-25.87-15.1-4.74-30.56-8.32-45.76-12.77-32.58-9.54-62.86-23.79-89.19-45.5-32.71-26.97-55.2"
        + "-60.55-63.07-102.66-6.35-34.01-1.55-66.99,11.95-98.76,6.33-14.89,14.57-28.69,24.02-41.96-15.57,"
        + "46.82-17.84,93.81-2.33,141.05,15.35,46.77,43.26,84.62,81.79,114.96-4.29-5.92-8.72-11.74-12.83"
        + "-17.78-21.27-31.31-38.34-64.69-49.35-101.02-12.12-39.98-10.37-79.59,3.64-118.72,12.34-34.45,"
        + "33.51-62.7,61.77-85.72,6.25-5.09,12.96-9.62,19.27-14.65,2.01-1.6,3.93-3.71,5.01-6.01,13.68-29,"
        + "29.12-57,46.94-83.67,1.03-1.54,2.11-3.04,3.43-4.94Zm-61.18,391.71c-2.9-6.33-6.06-12.09-8.24"
        + "-18.21-6.4-17.93-5.79-35.2,6.54-50.73,6.87-8.66,16.07-14.2,26.25-18.17,18.36-7.16,37.64-9.49,"
        + "57.11-9.49,14.47,0,28.98,1.1,43.39,2.57,22.8,2.33,45.23,6.9,66.91,14.45,13.64,4.75,27.34,6.97,"
        + "41.62,3.74,11.02-2.49,20.7-7.17,27.6-16.57,1.09-1.48,1.2-2.49,.02-3.93-4.46-5.42-8.75-10.97"
        + "-13.26-16.34-.8-.96-2.26-1.64-3.52-1.89-14.86-2.92-29.88-5.17-44.58-8.72-21.19-5.1-40.94-13.64"
        + "-58.22-27.35-1.31-1.04-3.75-1.41-5.47-1.07-19.33,3.81-38.7,7.49-57.91,11.88-19.68,4.5-39.07,"
        + "10.09-57.69,18.13-12.45,5.38-22.78,12.86-28.13,25.87-.05,.13-.38,.16-1.53,.59,0-4.01-.23-7.69,"
        + ".05-11.32,.72-9.37,4.64-17.59,10.03-25.08,13.96-19.39,31.86-34.43,52.18-46.75,.73-.44,1.41-.98,"
        + "2.12-1.47l-.26-.77c-8.48,1.13-16.96,2.25-25.69,3.41-1.12-6.22,.54-11.82,3.2-17.01,2.93-5.7,"
        + "6.29-11.22,9.83-16.57,10.44-15.79,15.6-33.06,15.07-51.99-.3-10.74-.71-21.47-1.08-32.55,5.29,"
        + "13.58,13.09,25.2,24.05,34.56,10.97,9.36,23.64,15.2,37.62,18.43-2.81-3.88-5.81-7.42-8.84-10.95"
        + "-10.44-12.18-20.45-24.64-28.04-38.89-11.29-21.22-14.73-44.35-16.85-67.83-.8-8.91-1.62-17.81"
        + "-2.52-27.74-.5,1.02-.66,1.32-.79,1.64-4.93,12.47-9.83,24.95-14.8,37.4-13.48,33.72-26.17,67.72"
        + "-34.29,103.21-3.8,16.59-5.2,33.35-.26,49.95,2.07,6.96,5.28,13.59,7.75,19.8-8.28,2.55-17.2,4.87"
        + "-25.8,8.04-15.74,5.79-26.21,17.17-30.98,33.07-2.66,8.87-4.65,18.25-4.91,27.46-.37,13.15,.59,"
        + "26.41,1.92,39.53,2.78,27.45,16.12,49.14,37.71,65.98,.78,.61,1.7,1.05,2.69,1.65ZM506.2,62.58c"
        + "-1.23,4.03-2.45,8.06-3.68,12.09l1.04,.3c1.08-4.13,4.99-7.44,2.63-12.39Z";

    internal static IReadOnlyList<Segment> Segments { get; } = Parse(PathData);

    // The subset of SVG path syntax the favicon uses: M, L, C and Z, absolute and relative,
    // with implicit repetition and numbers such as "-.5".
    internal static List<Segment> Parse(string data)
    {
        var segments = new List<Segment>();
        var index = 0;
        var command = '\0';
        double x = 0, y = 0, startX = 0, startY = 0;
        while (true)
        {
            SkipSeparators();
            if (index >= data.Length)
                break;
            if (char.IsLetter(data[index]))
                command = data[index++];
            switch (command)
            {
                case 'Z' or 'z':
                    x = startX;
                    y = startY;
                    segments.Add(new Segment(Kind.Close, Unit(x, OriginX), Unit(y, OriginY)));
                    // Numbers after Z would be an error; a following command letter is required.
                    command = '\0';
                    break;
                case 'M' or 'm':
                    (x, y) = Point(command == 'm');
                    (startX, startY) = (x, y);
                    segments.Add(new Segment(Kind.Move, Unit(x, OriginX), Unit(y, OriginY)));
                    // Further pairs are implicit line commands.
                    command = command == 'm' ? 'l' : 'L';
                    break;
                case 'L' or 'l':
                    (x, y) = Point(command == 'l');
                    segments.Add(new Segment(Kind.Line, Unit(x, OriginX), Unit(y, OriginY)));
                    break;
                case 'C' or 'c':
                    var relative = command == 'c';
                    var (x1, y1) = Point(relative);
                    var (x2, y2) = Point(relative);
                    (x, y) = Point(relative);
                    segments.Add(
                        new Segment(Kind.Curve, Unit(x, OriginX), Unit(y, OriginY), Unit(x1, OriginX), Unit(y1, OriginY), Unit(x2, OriginX), Unit(y2, OriginY))
                    );
                    break;
                default:
                    throw new FormatException($"Unsupported path command at {index}.");
            }
        }
        return segments;

        (double, double) Point(bool relative)
        {
            var px = Number();
            var py = Number();
            return relative ? (x + px, y + py) : (px, py);
        }

        double Number()
        {
            SkipSeparators();
            var start = index;
            if (index < data.Length && (data[index] == '-' || data[index] == '+'))
                index++;
            var dot = false;
            while (index < data.Length && (char.IsAsciiDigit(data[index]) || (data[index] == '.' && !dot)))
                dot |= data[index++] == '.';
            return double.Parse(data.AsSpan(start, index - start), System.Globalization.CultureInfo.InvariantCulture);
        }

        void SkipSeparators()
        {
            while (index < data.Length && (data[index] == ',' || char.IsWhiteSpace(data[index])))
                index++;
        }
    }

    private static double Unit(double value, double origin) => (value - origin) / Side;
}
